// Overleaf through its official Git access. Agents read what is at Overleaf, and every change goes there as one commit whose differences
// the owner has seen. Each project also has a copy in a folder, for sessions that work in it.
//
// Git works in a copy of Baton's own (`store`), with Baton's settings and with the address written out in every command. The folder holds
// plain files and no Git at all: whoever works there, an agent or a co-author, can put any file into it, and none of them is ever a setting,
// an address or a command. The key is given to Git by a helper that takes it from the Keychain (see main.ts, "credential"); it is in no
// command line, no environment and no file.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DiffFile } from "../types.ts";
import { DATA, HOME, agentEnv, clip, ensureDir, expand, now, oneLine, run, tilde, which } from "../util.ts";
import type { Connection } from "./catalog.ts";
import { Unsure } from "./client.ts";
import { Http } from "./http.ts";
import type { Backend } from "./index.ts";
import type { Result, Tool } from "./mcp.ts";
import { SignIn } from "./oauth.ts";
import { cardDiff, honest } from "./shape.ts";

export const BASE = process.env.BATON_OVERLEAF || "https://git.overleaf.com/";
type Project = NonNullable<Connection["projects"]>[number];
type Conn = Pick<Connection, "id">;
/** The project's id from a link, or as it is. */
export const projectId = (s: string): string | null =>
  s
    .trim()
    .match(/(?:^|\/(?:project|git)\/|overleaf\.com\/)([0-9a-f]{24})(?:[/?#]|$)/i)?.[1]
    .toLowerCase() ?? null;

// ---------------------------------------------------------------- Git
/** Baton itself, as a program that Git can ask for the key. */
const self = () =>
  /\bbun(\.exe)?$/.test(process.execPath) ? [process.execPath, "run", join(import.meta.dir, "../main.ts")] : [process.execPath];
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const store = (c: Conn, id: string) => join(DATA, "overleaf", `${c.id}-${id}.git`);
interface Opts {
  /** Baton's copy. Without it, Git works on nothing but the address it is given. */ repo?: string;
  /** Where the files are, for the few commands that look at them. */ files?: string;
  index?: string;
  stdin?: string;
  timeout?: number;
  max?: number;
  /** Whose change it is: name and address. */ by?: [string, string];
  /** Results other than success that are an answer too. */ codes?: number[];
}
async function raw(c: Conn, args: string[], o: Opts = {}) {
  const bin = which("git");
  if (!bin) throw new Http("Git is not installed on this Mac");
  const env: Record<string, string> = Object.fromEntries(Object.entries(agentEnv()).filter(([k]) => !k.startsWith("GIT_"))),
    [name, email] = o.by ?? ["Baton", "baton@localhost"];
  Object.assign(env, {
    // Neither the Mac's nor the owner's Git settings count: they can name helpers that keep the key, other addresses, and commands.
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LITERAL_PATHSPECS: "1",
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
    BATON_DATA: DATA,
  });
  for (const k of ["BATON_SECRETS", "BATON_OVERLEAF"]) if (process.env[k]) env[k] = process.env[k]!; // set in tests only
  if (o.repo) env.GIT_DIR = o.repo;
  if (o.files) env.GIT_WORK_TREE = o.files;
  if (o.index) env.GIT_INDEX_FILE = o.index;
  const set = [
    "core.hooksPath=/dev/null",
    "core.attributesFile=/dev/null",
    "core.excludesFile=/dev/null",
    "core.symlinks=false",
    "core.fileMode=false",
    "core.fsmonitor=false",
    "core.protectHFS=true",
    "commit.gpgsign=false",
    "merge.directoryRenames=false",
    "credential.helper=",
    `credential.helper=!${[...self(), "credential", c.id].map(sh).join(" ")}`,
  ];
  return run([bin, ...set.flatMap((x) => ["-c", x]), ...args], {
    cwd: o.files ?? "/",
    env,
    timeout: o.timeout ?? 30_000,
    stdin: o.stdin,
    max: o.max,
  });
}
/** What Git says, or what went wrong in words for people. */
export async function git(c: Conn, args: string[], o: Opts = {}): Promise<string> {
  const r = await raw(c, args, o);
  if (r.cut) throw new Http("This is too large to be read here. Use the copy on this Mac.");
  if (!r.code || o.codes?.includes(r.code)) return r.out;
  const e = r.err.replace(/\b[0-9a-f]{24,64}\b/gi, "…"), // a project's name can contain any number, also 403
    sure = (x: Http) => Object.assign(x, { unsent: true });
  if (/authentication failed|could not read (username|password)|invalid username|403/i.test(e))
    throw sure(new SignIn("Overleaf does not take the key. Make a new one there.", 401));
  if (/not found|does not exist|repository .* not|404/i.test(e))
    throw sure(new Http("Overleaf has no such project for you, or it does not offer Git access"));
  if (/could not resolve|failed to connect|couldn't connect/i.test(e)) throw sure(new Http("No connection to Overleaf"));
  if (r.timedOut) throw new Http("Overleaf did not answer in time");
  if (/connection|timed out|unable to access|hung up|unexpected disconnect|rpc failed/i.test(e))
    throw new Http("No connection to Overleaf");
  throw new Http(`Git: ${oneLine(e.replace(/^(hint|warning):.*$/gm, ""), 300) || "failed"}`);
}
/** Names come separated by zeros, so that no name can look like two, or like something else. */
const list = async (c: Conn, args: string[], o: Opts = {}) => (await git(c, args, o)).split("\0").filter(Boolean);
const temp = (what: string) => join(ensureDir(join(DATA, "run")), `${what}-${crypto.randomUUID().slice(0, 8)}`);
/** An index for one piece of work. It is gone afterwards, whatever happens. */
async function withIndex<T>(f: (index: string) => Promise<T>): Promise<T> {
  const i = temp("index");
  try {
    return await f(i);
  } finally {
    for (const x of [i, i + ".lock"]) rmSync(x, { force: true });
  }
}
const locks = new Map<string, Promise<unknown>>();
/** One thing at a time per project. Whoever is stopped while waiting has done nothing. */
function alone<T>(id: string, f: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const go = () => (halt(signal), f()),
    p = (locks.get(id) || Promise.resolve()).then(go, go);
  locks.set(
    id,
    p.catch(() => {}),
  );
  return p;
}
const halt = (signal?: AbortSignal) => {
  if (signal?.aborted) throw Object.assign(new Http("Stopped before anything was sent"), { unsent: true });
};

// ---------------------------------------------------------------- the two versions
/** Overleaf's version, as Baton last got it. */
const THEIRS = "refs/baton/overleaf",
  /** File by file, the version from Overleaf that the one in the folder comes from. What differs from it was done on this Mac. */
  MINE = "refs/baton/folder",
  AUX =
    "*.aux *.log *.out *.toc *.lof *.lot *.fls *.fdb_latexmk *.synctex.gz *.synctex(busy) *.blg *.bbl *.bcf *.run.xml *.nav *.snm *.vrb *.xdv *.dvi .DS_Store _minted*/ __pycache__/".split(
      " ",
    ),
  /** Overleaf takes no larger file. */ LARGE = 50_000_000;
const dir = (c: Conn, p: Project) => {
  const d = expand(p.folder || "");
  if (!d || !existsSync(d) || !existsSync(store(c, p.id)))
    throw new Http(`The folder of "${p.name}" is gone. Remove the project in Baton and add it again.`);
  return d;
};
interface Blob {
  mode: string;
  id: string;
}
/** One file in two versions. */
interface Piece {
  path: string;
  from: Blob | null;
  to: Blob | null;
}
async function compare(c: Conn, repo: string, a: string, b: string): Promise<Piece[]> {
  const l = await list(c, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", a, b], { repo, max: 20_000_000 }),
    out: Piece[] = [],
    blob = (mode: string, id: string) => (/^0+$/.test(mode) ? null : { mode, id });
  for (let i = 0; i + 1 < l.length; i += 2) {
    const [m1, m2, a1, a2] = l[i].slice(1).split(" ");
    out.push({ path: l[i + 1], from: blob(m1, a1), to: blob(m2, a2) });
  }
  return out;
}
/** Is this path one inside the project, for Git and for a Mac? ".git" has more spellings there than one sees. */
const allowed = (s: string) =>
  !!s &&
  !/[\0\ufffd]/.test(s) &&
  s
    .split("/")
    .every(
      (x) => x && x !== "." && x !== ".." && x.replace(/[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g, "").toLowerCase() !== ".git",
    );
const inside = (p: unknown): string => {
  const s = String(p ?? "").replace(/^\.\//, "");
  if (!allowed(s) || s.includes("\\")) throw new Http(`Not a path inside the project: ${clip(String(p), 100)}`);
  return s;
};
/** On a Mac, names that differ only in case or in the way an accent is written are one file. For Overleaf they are two. */
const fold = (s: string) => s.normalize("NFC").toLowerCase();
const oneFile = (folder: string, a: string, b: string) => {
  const [x, y] = [a, b].map((p) => lstatSync(join(folder, p), { throwIfNoEntry: false }));
  return !!x && !!y && x.ino === y.ino && x.dev === y.dev;
};
/** What lies in the folder under this name: nothing, a file with this content, or something that is not to be touched. */
function lies(folder: string, path: string, like: Blob | null): string | null {
  const up = path.split("/").slice(0, -1);
  let at = folder;
  for (const x of up) {
    at = join(at, x);
    const s = lstatSync(at, { throwIfNoEntry: false });
    if (!s) return null;
    if (!s.isDirectory()) return "other"; // also a link: it leads somewhere else
  }
  const s = lstatSync(join(folder, path), { throwIfNoEntry: false });
  if (!s) return null;
  if (!s.isFile() || s.size > 4 * LARGE) return "other";
  const b = readFileSync(join(folder, path));
  return new Bun.CryptoHasher(like?.id.length === 64 ? "sha256" : "sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
}
/**
 * Brings the folder from version `from` to Overleaf's version `to`, file by file. Only what lies there exactly as Overleaf last had it is
 * replaced. Everything else stays, whatever the reason: it was changed here, made here, or is in the way. It then counts as this Mac's own
 * change, and what others did to the same file is put together with it when the folder is sent. Gives back the files that stayed.
 */
async function follow(c: Conn, p: Pick<Project, "id">, folder: string, from: string, to: string): Promise<string[]> {
  const repo = store(c, p.id),
    placed: Piece[] = [],
    left: string[] = [],
    all = await compare(c, repo, from, to),
    // A file that got a name which this disk takes for the same: the old name goes, but the file does not.
    stays = new Map(
      all.some((x) => !x.to)
        ? (await list(c, ["ls-tree", "-r", "-z", "--name-only", to], { repo, max: 20_000_000 })).map((p) => [fold(p), p])
        : [],
    ),
    renamed = all.filter((x) => !x.to && stays.has(fold(x.path)) && oneFile(folder, x.path, stays.get(fold(x.path))!)),
    old = (x: Piece) => (x.from ? undefined : renamed.find((y) => fold(y.path) === fold(x.path))),
    /** What lay there as Overleaf last had it. */ before = (x: Piece) => (x.from ?? old(x)?.from)?.id ?? null,
    respell = (x: Piece) => old(x) && renameSync(join(folder, old(x)!.path), join(folder, x.path));
  const have = (x: Piece) => {
    const file = (b: Blob | null) => !b || b.mode.startsWith("10") || b.mode === "120000";
    return allowed(x.path) && file(x.to) && file(x.from) ? lies(folder, x.path, x.to ?? x.from) : "other";
  };
  const stage = temp("files");
  try {
    // First what goes, so that a folder can take the place of a file, and the other way round.
    for (const x of all) {
      if (x.to || renamed.includes(x)) continue;
      const h = have(x);
      if (h !== null && h !== x.from!.id) {
        left.push(x.path);
        continue;
      }
      if (h !== null)
        try {
          rmSync(join(folder, x.path));
        } catch {
          left.push(x.path); // it may not be written there
          continue;
        }
      placed.push(x);
      for (let d = dirname(x.path); d !== "."; d = dirname(d))
        try {
          rmdirSync(join(folder, d)); // only when nothing is left in it
        } catch {
          break;
        }
    }
    const news: Piece[] = [];
    for (const x of all) {
      if (!x.to) continue;
      const h = have(x);
      if (h === x.to.id) (placed.push(x), respell(x));
      else if (h === before(x)) news.push(x);
      else left.push(x.path);
    }
    if (news.length) {
      mkdirSync(stage, { recursive: true, mode: 0o700 });
      await withIndex(async (index) => {
        await git(c, ["read-tree", to], { repo, index });
        // Two names that are one on a Mac: the second finds the first there, and is left out.
        await git(c, ["checkout-index", "-q", "-z", "--stdin"], {
          repo,
          index,
          files: stage,
          stdin: news.map((x) => x.path + "\0").join(""),
          timeout: 120_000,
          codes: [1, 128],
        });
      });
    }
    for (const x of news) {
      const s = join(stage, x.path),
        d = join(folder, x.path);
      // Looked at once more, right before: an agent may be writing at this moment.
      if (lies(stage, x.path, x.to) !== x.to!.id || lies(folder, x.path, x.to) !== before(x)) {
        left.push(x.path);
        continue;
      }
      try {
        mkdirSync(dirname(d), { recursive: true });
        chmodSync(s, x.to!.mode === "100755" ? 0o755 : 0o644);
        respell(x);
        try {
          renameSync(s, d);
        } catch (e: any) {
          if (e.code !== "EXDEV") throw e;
          copyFileSync(s, d); // the home folder can be on another disk
        }
        // Only now. What counts as taken over without being there would look like this Mac's wish to undo it.
        placed.push(x);
      } catch {
        left.push(x.path);
      }
    }
    for (const x of renamed) if (!left.some((p) => fold(p) === fold(x.path))) placed.push(x);
  } finally {
    rmSync(stage, { recursive: true, force: true });
    // What was brought over is written down, that and nothing else, also when something went wrong in the middle.
    await withIndex(async (index) => {
      await git(c, ["read-tree", from], { repo, index });
      const lines = [...placed.filter((x) => !x.to), ...placed.filter((x) => x.to)].map(
        (x) => (x.to ? `${x.to.mode} ${x.to.id}\t${x.path}` : `0 ${"0".repeat(x.from!.id.length)}\t${x.path}`) + "\0",
      );
      if (lines.length) await git(c, ["update-index", "-z", "--index-info"], { repo, index, stdin: lines.join("") });
      await git(c, ["update-ref", MINE, (await git(c, ["write-tree"], { repo, index })).trim()], { repo });
    });
  }
  return left;
}
const looked = new Map<string, number>(),
  stayed = new Map<string, string[]>();
async function fetch(c: Conn, p: Pick<Project, "id">, timeout = 60_000) {
  await git(c, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", BASE + p.id, `+HEAD:${THEIRS}`], {
    repo: store(c, p.id),
    timeout,
  });
  looked.set(store(c, p.id), now());
}
const catchUp = async (c: Conn, p: Project, d: string) =>
  void stayed.set(store(c, p.id), await follow(c, p, d, `${MINE}^{tree}`, `${THEIRS}^{tree}`));
/** Gets the newest version, and the folder follows. */
async function refresh(c: Conn, p: Project, age = 20_000) {
  const d = dir(c, p);
  if (now() - (looked.get(store(c, p.id)) || 0) < age) return d;
  await fetch(c, p);
  await catchUp(c, p, d);
  return d;
}

/** Makes the folder of a project. The name comes from the document's title when none is given. */
export async function clone(c: Conn, id: string, name: string | undefined, taken: string[]): Promise<Project> {
  const repo = store(c, id),
    root = join(HOME, "Overleaf");
  let folder = "";
  try {
    // First out of sight; the owner's folder is touched only when the project is really there.
    rmSync(repo, { recursive: true, force: true });
    ensureDir(dirname(repo));
    const head = await git(c, ["ls-remote", "--quiet", "--symref", BASE + id, "HEAD"], { timeout: 45_000 }),
      branch = head.match(/^ref: refs\/heads\/(\S+)\tHEAD$/m)?.[1] || "master";
    await git(c, ["init", "--quiet", "--bare", "--template=", repo]);
    ensureDir(join(repo, "info"));
    writeFileSync(join(repo, "info/exclude"), `# Files that LaTeX makes stay on this Mac\n${AUX.join("\n")}\n`);
    // What is on the disk is what is sent, letter by letter, and a co-author's settings for Git hide nothing from a card.
    writeFileSync(
      join(repo, "info/attributes"),
      "* -text !eol !crlf !ident !filter !diff !merge !working-tree-encoding !whitespace !conflict-marker-size\n",
    );
    await fetch(c, { id }, 180_000);
    let title = name?.trim() || "";
    if (!title)
      for (const f of (await list(c, ["ls-tree", "-r", "-z", "--name-only", THEIRS], { repo }))
        .filter((f) => f.endsWith(".tex"))
        .sort((a, b) => a.split("/").length - b.split("/").length)
        .slice(0, 200)) {
        const m = (await at(c, repo, THEIRS, f).catch(() => null))?.text.match(
          /^[^%\n]*\\title(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}/m,
        );
        if (m) {
          title = oneLine(m[1].replace(/\\\\|\\[a-zA-Z]+\*?|[{}$~]/g, " "), 60);
          break;
        }
      }
    title = honest(title) || `Project ${id.slice(-6)}`;
    while (taken.includes(title.toLowerCase())) title += " 2";
    const slug =
      title
        .replace(/[^\p{L}\p{M}\p{N}._ -]+/gu, " ")
        .replace(/\s+/g, " ")
        .replace(/^[. ]+/, "")
        .trim()
        .slice(0, 60) || `Project ${id.slice(-6)}`;
    let free = join(root, slug);
    for (let n = 2; existsSync(free); n++) free = join(root, `${slug} ${n}`);
    ensureDir(root);
    mkdirSync((folder = free));
    const empty = (await git(c, ["mktree"], { repo, stdin: "" })).trim();
    const p: Project = { id, name: title, folder: tilde(folder), branch };
    stayed.set(repo, await follow(c, p, folder, empty, `${THEIRS}^{tree}`));
    return p;
  } catch (e) {
    if (folder) rmSync(folder, { recursive: true, force: true }); // made a moment ago, by nobody else
    rmSync(repo, { recursive: true, force: true });
    throw e;
  }
}
/** Baton's own copy goes with the project. The folder stays. */
export const wipe = (c: Conn, id: string) =>
  alone(store(c, id), async () => {
    rmSync(store(c, id), { recursive: true, force: true });
    looked.delete(store(c, id));
    stayed.delete(store(c, id));
  });

/** A file of one version as text. Null: there is none. */
async function at(c: Conn, repo: string, rev: string, path: string): Promise<{ mode: string; text: string } | null> {
  const [l] = await list(c, ["ls-tree", "-z", "--full-tree", rev, "--", path], { repo }),
    m = l?.match(/^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s);
  if (!m || m[4] !== path) return null;
  if (m[2] !== "blob") throw new Http(`${path} is not a file`);
  return { mode: m[1], text: await git(c, ["cat-file", "blob", m[3]], { repo, max: 4_000_000 }) };
}

// ---------------------------------------------------------------- changes
interface Change {
  path: string;
  mode: string;
  /** Null: there is no such file. */ before: string | null;
  after: string | null;
}
/** What the wanted changes come to, on top of Overleaf's version. */
async function work(c: Conn, repo: string, wanted: any[]): Promise<Change[]> {
  const m = new Map<string, Change>();
  for (const x of wanted) {
    const path = inside(x?.path);
    let old = m.get(path);
    if (!old) {
      const f = await at(c, repo, THEIRS, path);
      old = { path, mode: f?.mode ?? "100644", before: f?.text ?? null, after: f?.text ?? null };
    }
    let text = old.after;
    if (x.delete !== true && /[\ufffd\0]/.test(old.before ?? "")) throw new Http(`${path} is not a UTF-8 text, so it is not changed here`);
    if (old.mode === "120000") throw new Http(`${path} is a link, so it is not changed here`);
    if (x.delete === true) {
      if (text == null) throw new Http(`There is no file ${path}`);
      text = null;
    } else if (typeof x.content === "string") text = x.content;
    else if (Array.isArray(x.edits) && x.edits.length) {
      if (text == null) throw new Http(`There is no file ${path}`);
      for (const e of x.edits) {
        const a = String(e?.old ?? ""),
          n = a ? text!.split(a).length - 1 : 0;
        if (n !== 1) throw new Http(`${path}: "${oneLine(a, 80)}" occurs ${n} times, it has to occur exactly once. Read the file again.`);
        text = text!.replace(a, () => String(e.new ?? ""));
      }
    } else throw new Http(`${path}: give "edits", "content" or "delete"`);
    m.set(path, { ...old, after: text });
  }
  const l = [...m.values()].filter((x) => x.after !== x.before);
  if (!l.length) throw new Http("Nothing would change");
  return l;
}
/** Overleaf wants a name for a change. It is the owner's own from the Mac's Git settings, if there is one. */
async function person(): Promise<[string, string] | undefined> {
  const get = async (k: string) => (await run([which("git")!, "config", "--global", "--get", k], { cwd: "/" })).out.trim(),
    [name, email] = await Promise.all([get("user.name"), get("user.email")]);
  return email ? [name || email, email] : undefined;
}
const commit = async (c: Conn, repo: string, parents: string[], tree: string, message: string, by?: [string, string]) =>
  (await git(c, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { repo, stdin: message, by })).trim();
/** Sends one new version. Overleaf refuses it when somebody else was faster; nobody is ever overwritten. */
async function push(c: Conn, p: Project, rev: string, signal?: AbortSignal) {
  const repo = store(c, p.id);
  halt(signal);
  try {
    await git(c, ["push", "--quiet", BASE + p.id, `${rev}:refs/heads/${p.branch || "master"}`], { repo, timeout: 90_000 });
  } catch (e) {
    if (!(e instanceof Http) || e.unsent) throw e;
    if (/rejected|fetch first|non-fast-forward/i.test(e.message)) throw Object.assign(new Http(LATER), { unsent: true });
    // The line broke. Overleaf itself knows whether it has the new version.
    const there = await fetch(c, p, 30_000).then(
      () =>
        git(c, ["merge-base", "--is-ancestor", rev, THEIRS], { repo }).then(
          () => true,
          () => false,
        ),
      () => false,
    );
    if (there) return;
    throw new Unsure("The connection to Overleaf broke off. It is not known whether the change arrived; look before you try again.");
  }
  await git(c, ["update-ref", THEIRS, rev], { repo });
  await fetch(c, p).catch(() => {}); // sent is sent
}

/** The folder as it is now: what of it can be sent, and what cannot. */
async function snapshot(c: Conn, p: Project, d: string): Promise<{ tree: string; left: string[] }> {
  const repo = store(c, p.id);
  return withIndex(async (index) => {
    const o = { repo, index, files: d };
    await git(c, ["read-tree", `${MINE}^{tree}`], { repo, index });
    await git(c, ["update-index", "-q", "--refresh"], { ...o, timeout: 60_000, codes: [1] });
    const had = await list(c, ["ls-files", "-z"], { repo, index, max: 20_000_000 }),
      one = new Map(had.map((f) => [fold(f), f])),
      left: string[] = [],
      send: string[] = [];
    for (const f of await list(c, ["diff-files", "-z", "--name-only"], { ...o, max: 20_000_000 })) {
      const s = lstatSync(join(d, f), { throwIfNoEntry: false });
      if (s && !s.isFile() && !s.isDirectory()) left.push(f);
      else send.push(f);
    }
    for (const f of await list(c, ["ls-files", "-z", "--others", "--exclude-standard"], { ...o, max: 20_000_000 })) {
      if (one.has(fold(f)) && oneFile(d, f, one.get(fold(f))!)) continue;
      const s = lstatSync(join(d, f), { throwIfNoEntry: false });
      if (!s) continue;
      // The document itself is made here too, and Overleaf makes its own.
      if (/\.pdf$/.test(f) && existsSync(join(d, f.replace(/\.pdf$/, ".tex")))) continue;
      // Links lead out of the project, and a folder with a Git of its own is another project.
      if (!s.isFile() || !allowed(f)) left.push(f);
      else send.push(f);
    }
    const big = send.find((f) => (lstatSync(join(d, f), { throwIfNoEntry: false })?.size || 0) > LARGE);
    if (big) throw new Http(`${big} is larger than 50 MB. Overleaf does not take it.`);
    if (send.length)
      await git(c, ["update-index", "-z", "--add", "--remove", "--stdin"], {
        ...o,
        stdin: send.map((f) => f + "\0").join(""),
        timeout: 60_000,
      });
    return { tree: (await git(c, ["write-tree"], { repo, index })).trim(), left };
  });
}
/** The folder put together with what others have done at Overleaf meanwhile, and what that changes there. */
async function together(c: Conn, p: Project, d: string): Promise<{ tree: string; mine: string; pieces: Piece[]; left: string[] }> {
  const repo = store(c, p.id),
    { tree: mine, left } = await snapshot(c, p, d),
    // Three versions, for Git's own way of putting changes together: where both come from, and both sides.
    base = await commit(c, repo, [], `${MINE}^{tree}`, "base"),
    ours = await commit(c, repo, [base], mine, "folder"),
    theirs = await commit(c, repo, [base], `${THEIRS}^{tree}`, "overleaf"),
    r = await raw(c, ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", theirs, ours], { repo }),
    [tree, ...both] = r.out.split("\0").filter(Boolean);
  if (r.code === 1)
    throw new Http(
      `Changed here and at Overleaf in the same places: ${both.join(", ")}. Read Overleaf's version (read_file), put both together, send that with change_files, and write the same text into the folder.`,
    );
  if (r.code || !/^[0-9a-f]{40,64}$/.test(tree || "")) throw new Http("The changes could not be put together");
  const pieces = await compare(c, repo, `${THEIRS}^{tree}`, tree);
  if (!pieces.length) throw new Http(`The folder is the same as Overleaf's version${left.length ? `. Not sent: ${left.join(", ")}` : ""}`);
  if (pieces.length > 60) throw new Http(`${pieces.length} files are too many for one step`);
  return { tree, mine, pieces, left };
}
const size = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} kB`);
/** What the owner sees of a file. What is not a text cannot be shown; then it says so. */
async function shown(c: Conn, repo: string, x: Piece): Promise<DiffFile> {
  const get = async (b: Blob | null) => {
      if (!b) return null;
      const n = +(await git(c, ["cat-file", "-s", b.id], { repo })),
        r = await raw(c, ["cat-file", "blob", b.id], { repo, max: 1_000_000 });
      return { n, odd: /[\0\ufffd]/.test(r.cut ? r.out.slice(0, -4) : r.out), text: r.out, cut: r.cut };
    },
    [a, b] = await Promise.all([get(x.from), get(x.to)]);
  if (a?.odd || b?.odd) {
    const what = !a ? `new, ${size(b!.n)}` : !b ? `removed, ${size(a.n)}` : `${size(a.n)}, then ${size(b.n)}`;
    return { path: honest(x.path), diff: `⋯ Not a UTF-8 text: ${what}`, add: 0, del: 0 };
  }
  if (a?.cut || b?.cut) throw new Http(`${x.path} is too large to be looked at on a card. Leave it out, or let the user upload it.`);
  return cardDiff(x.path, a?.text ?? null, b?.text ?? null);
}

// ---------------------------------------------------------------- the tools
const P = { type: "string", description: "Name of the project. Not needed when there is only one." },
  R = { readOnlyHint: true, openWorldHint: false },
  W = { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  tool = (name: string, description: string, properties: any, required: string[], annotations: Tool["annotations"]): Tool => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations,
  });
const TOOLS: Tool[] = [
  tool("list_projects", "The user's Overleaf projects, and the folder on this Mac where each has a copy.", {}, [], R),
  tool("list_files", "The files of a project, as they are at Overleaf now.", { project: P }, [], R),
  tool(
    "read_file",
    "One file as it is at Overleaf now.",
    { project: P, path: { type: "string" }, from_line: { type: "integer" }, lines: { type: "integer", description: "How many lines" } },
    ["path"],
    R,
  ),
  tool("search", "Lines that contain a text, in all files of a project.", { project: P, text: { type: "string" } }, ["text"], R),
  tool(
    "change_files",
    "Changes files at Overleaf in one step. The user sees the differences first.",
    {
      project: P,
      message: { type: "string", description: "What is changed and why, in one line" },
      changes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            edits: {
              type: "array",
              description: 'Pieces to replace. "old" has to occur exactly once.',
              items: { type: "object", properties: { old: { type: "string" }, new: { type: "string" } }, required: ["old", "new"] },
            },
            content: { type: "string", description: "The whole text, for a new file" },
            delete: { type: "boolean" },
          },
          required: ["path"],
        },
      },
    },
    ["message", "changes"],
    W,
  ),
  tool(
    "push_folder",
    "Sends what was changed in the project's folder on this Mac to Overleaf. The user sees the differences first.",
    { project: P, message: { type: "string", description: "What is changed and why, in one line" } },
    ["message"],
    W,
  ),
];
const say = (text: string): Result => ({ content: [{ type: "text", text }] });
/** The owner's yes is for what was on the card. If a file has changed since, by whoever, it has to be shown again. */
const LATER = "The files have changed since the user looked at this. Nothing was sent. Read them again and repeat the request.",
  /** On the card and in Overleaf's history alike. */ line = (m: unknown) => oneLine(String(m), 300) || "Change",
  few = (l: string[]) => l.slice(0, 20).join(", ") + (l.length > 20 ? ` and ${l.length - 20} more` : "");
export function overleaf(c: Connection): Backend {
  const pick = (name: unknown): Project => {
    const l = c.projects || [],
      n = String(name ?? "")
        .trim()
        .toLowerCase(),
      p = n
        ? l.find((x) => x.name.toLowerCase() === n || x.id === n) ||
          l.filter((x) => x.name.toLowerCase().includes(n)).find((_, _i, a) => a.length === 1)
        : l.length === 1
          ? l[0]
          : null;
    if (!p)
      throw new Http(
        l.length ? `Which project? ${l.map((x) => `"${x.name}"`).join(", ")}` : "The user has added no Overleaf project in Baton yet",
      );
    return p;
  };
  /** What the folder did not take over, because this Mac has a version of its own. */
  const own = (p: Project) => {
    const l = stayed.get(store(c, p.id)) || [];
    return l.length ? `\nNot updated in the folder, because this Mac has its own version: ${few(l)}` : "";
  };
  return {
    tools: async () => TOOLS,
    lasting(t, args) {
      // The project itself, not what the agent calls it.
      const p = pick(args.project);
      return {
        key: `${t.name} ${p.id}`,
        label: "Always for this project",
        hint: `${t.name === "push_folder" ? "Whatever is in the folder of" : "Every change to"} "${p.name}", in this session. It can be undone in Overleaf's history.`,
      };
    },
    async preview(t, args) {
      const p = pick(args.project),
        repo = store(c, p.id);
      return alone(repo, async () => {
        const d = await refresh(c, p, 0),
          title = `${p.name}: ${line(args.message)}`;
        if (t.name === "push_folder") {
          const { pieces } = await together(c, p, d),
            files: DiffFile[] = [];
          for (const x of pieces) files.push(await shown(c, repo, x));
          return { title, files, plan: JSON.stringify(pieces) };
        }
        const l = await work(c, repo, args.changes);
        return { title, files: l.map((x) => cardDiff(x.path, x.before, x.after)), plan: JSON.stringify(l) };
      });
    },
    async run(t, args, o) {
      if (t.name === "list_projects") {
        const l = c.projects || [];
        return say(l.length ? l.map((p) => `- ${p.name}: ${p.folder}`).join("\n") : "The user has added no Overleaf project in Baton yet.");
      }
      const p = pick(args.project),
        repo = store(c, p.id);
      return alone(
        repo,
        async () => {
          switch (t.name) {
            case "list_files": {
              const d = await refresh(c, p),
                l = await list(c, ["ls-tree", "-r", "-l", "-z", "--full-tree", THEIRS], { repo, max: 2_000_000 }),
                n = (await compare(c, repo, `${MINE}^{tree}`, (await snapshot(c, p, d)).tree)).length;
              return say(
                `${p.name}, ${l.length} files. Copy on this Mac: ${p.folder}${n ? ` (${n} changes there are not at Overleaf yet)` : ""}${own(p)}\n` +
                  l.map((x) => honest(x.replace(/^\S+ \S+ \S+\s+(\S+)\t(.*)$/s, "$2 ($1 bytes)"))).join("\n"),
              );
            }
            case "read_file": {
              await refresh(c, p);
              const path = inside(args.path),
                s = (await at(c, repo, THEIRS, path))?.text;
              if (s == null) throw new Http(`There is no file ${path}`);
              if (s.includes("\0")) return say(`${path} is not a text. The copy on this Mac: ${join(p.folder!, path)}`);
              const l = s.split("\n"),
                from = Math.max(1, args.from_line || 1);
              if (from === 1 && !args.lines) return say(s);
              return say(
                `Lines ${from} to ${Math.min(l.length, from - 1 + (args.lines || l.length))} of ${l.length}\n${l.slice(from - 1, args.lines ? from - 1 + args.lines : undefined).join("\n")}`,
              );
            }
            case "search": {
              await refresh(c, p);
              const r = await raw(c, ["grep", "-n", "-I", "-i", "-F", "-e", String(args.text), THEIRS], { repo, max: 60_000 }),
                l = r.out.split("\n").map((x) => (x.startsWith(THEIRS + ":") ? x.slice(THEIRS.length + 1) : x));
              return say((l.join("\n").trim() || "Nothing found") + (r.cut ? "\n[More was found. Search for something narrower.]" : ""));
            }
            case "change_files": {
              const d = await refresh(c, p, 0),
                l = await work(c, repo, args.changes);
              if (o.plan !== undefined && JSON.stringify(l) !== o.plan) throw new Http(LATER);
              const tree = await withIndex(async (index) => {
                await git(c, ["read-tree", THEIRS], { repo, index });
                const lines: string[] = [];
                for (const x of l) {
                  const blob = x.after == null ? null : (await git(c, ["hash-object", "-w", "--stdin"], { repo, stdin: x.after })).trim();
                  lines.push(blob ? `${x.mode} ${blob}\t${x.path}\0` : `0 ${"0".repeat(40)}\t${x.path}\0`);
                }
                // What goes comes first, so that a folder can take the place of a file.
                lines.sort((a, b) => Number(b.startsWith("0 ")) - Number(a.startsWith("0 ")));
                await git(c, ["update-index", "-z", "--index-info"], { repo, index, stdin: lines.join("") });
                return (await git(c, ["write-tree"], { repo, index })).trim();
              });
              await push(c, p, await commit(c, repo, [THEIRS], tree, line(args.message), await person()), o.signal);
              await catchUp(c, p, d);
              return say(`Changed at Overleaf: ${l.map((x) => x.path).join(", ")}${own(p)}`);
            }
            case "push_folder": {
              const d = await refresh(c, p, 0),
                x = await together(c, p, d);
              if (o.plan !== undefined && JSON.stringify(x.pieces) !== o.plan) throw new Http(LATER);
              await push(c, p, await commit(c, repo, [THEIRS], x.tree, line(args.message), await person()), o.signal);
              // All that was in the folder is part of Overleaf's version now. The folder takes over what others had done; what was
              // changed in it again meanwhile stays, as a new change on top of what was sent.
              await git(c, ["update-ref", MINE, x.mine], { repo });
              await catchUp(c, p, d);
              return say(
                `Sent to Overleaf: ${x.pieces.map((f) => f.path).join(", ")}${x.left.length ? `\nNot sent (links, and folders with a Git of their own): ${few(x.left)}` : ""}${own(p)}`,
              );
            }
          }
          throw new Http(`Unknown tool ${t.name}`);
        },
        o.signal,
      );
    },
  };
}
/** Is the key good for this project? */
export const reachable = (c: Conn, id: string) => git(c, ["ls-remote", "--quiet", BASE + id, "HEAD"], { timeout: 45_000 });
