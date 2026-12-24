// Logins of the connected accounts. They are in the macOS Keychain and in this process, and nowhere else: not in Baton's files, not in
// the log, not on a command line, not in anything an agent or a client receives.
import { existsSync, readFileSync } from "node:fs";
import { IS_LINUX, IS_MAC } from "../platform.ts";
import { log, run, sleep, trustedHelper, writeJson } from "../util.ts";

const SERVICE = "Baton connection",
  /** The Keychain tool reads lines of 4096 characters and secret-tool allocates 8192 bytes; keep pieces safely below both limits. */
  PIECE = 3000;
interface Store {
  get(id: string): Promise<string | null>;
  set(id: string, v: string): Promise<void>;
  drop(id: string): Promise<void>;
}
const keychain: Store = {
  async get(id) {
    const r = await run(["/usr/bin/security", "find-generic-password", "-s", SERVICE, "-a", id, "-w"]);
    if (r.code === 44) return null; // not there
    if (r.code) throw new Error("The Mac's keychain could not be opened");
    return r.out.replace(/\n$/, "");
  },
  async set(id, v) {
    // Through its input: arguments of a program can be read by every other one.
    await run(["/usr/bin/security", "-i"], { stdin: `add-generic-password -U -s "${SERVICE}" -a "${id}" -w "${v}"\n` });
  },
  async drop(id) {
    await run(["/usr/bin/security", "delete-generic-password", "-s", SERVICE, "-a", id]);
  },
};
const batonSecretsBin = () => trustedHelper("baton-secrets");
const libsecret: Store = {
  async get(id) {
    const rustBin = batonSecretsBin();
    if (rustBin) {
      const r = await run([rustBin, "get", id], { timeout: 15_000 });
      if (r.timedOut || r.cut) throw new Error("The system keyring could not be read");
      if (r.code === 44) return null; // unambiguous miss from baton-secrets
      if (r.code !== 0) throw new Error("The system keyring could not be opened");
      return r.out;
    }
    const r = await run(["/usr/bin/secret-tool", "lookup", "application", "baton", "account", id], { timeout: 15_000 });
    if (r.timedOut || r.cut) throw new Error("The system keyring could not be read");
    // Exit 1 with empty stdout/stderr is a candidate miss. Non-empty stderr or other exit codes fail closed.
    if (r.code === 1 && !r.out && !r.err.trim()) return null;
    if (r.code !== 0) throw new Error("The system keyring could not be opened");
    return r.out.replace(/\n$/, "");
  },
  async set(id, v) {
    const rustBin = batonSecretsBin();
    if (rustBin) {
      const r = await run([rustBin, "set", id], { stdin: v, timeout: 15_000 });
      if (r.timedOut || r.cut || r.code !== 0) throw new Error("The system keyring did not accept the login");
      return;
    }
    // Exact bytes via stdin: never pass secrets on argv, and reject any diagnostic (GNOME secret-tool warns on truncation).
    const r = await run(
      ["/usr/bin/secret-tool", "store", `--label=${SERVICE}`, "application", "baton", "account", id],
      { stdin: v, timeout: 15_000 },
    );
    if (r.timedOut || r.cut || r.code !== 0 || r.err.trim()) throw new Error("The system keyring did not accept the login");
  },
  async drop(id) {
    const rustBin = batonSecretsBin();
    if (rustBin) {
      const r = await run([rustBin, "drop", id], { timeout: 15_000 });
      if (r.timedOut || r.cut || r.code !== 0) throw new Error("The system keyring could not remove the login");
      return;
    }
    const r = await run(["/usr/bin/secret-tool", "clear", "application", "baton", "account", id], { timeout: 15_000 });
    if (r.timedOut || r.cut || (r.code !== 0 && r.code !== 1)) throw new Error("The system keyring could not remove the login");
  },
};
/** Tests use a file of their own; nothing of them reaches the real Keychain or system keyring. */
const file = (path: string): Store => {
  const all = (): Record<string, string> => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
  return {
    get: async (id) => (Object.prototype.hasOwnProperty.call(all(), id) ? all()[id]! : null),
    set: async (id, v) => writeJson(path, { ...all(), [id]: v }),
    drop: async (id) => {
      const { [id]: _, ...rest } = all();
      writeJson(path, rest);
    },
  };
};
const unsupported: Store = {
  async get() {
    throw new Error("No supported system keyring on this platform");
  },
  async set() {
    throw new Error("No supported system keyring on this platform");
  },
  async drop() {
    throw new Error("No supported system keyring on this platform");
  },
};
const store = process.env.BATON_SECRETS ? file(process.env.BATON_SECRETS) : IS_MAC ? keychain : IS_LINUX ? libsecret : unsupported;

/** Names are Baton's own; anything else could mean something to the Keychain tool. */
const clean = (id: string) => {
  if (!/^[\w-]{1,60}$/.test(id)) throw new Error("Bad name of a login");
  return id;
};
/** The first piece says which others belong to it, so an interrupted change leaves the old login whole. */
const MAX_PIECES = 200;
const head = (v: string | null) => {
  const m = v?.match(/^([0-9a-f]{12}):(\d+):([A-Za-z0-9+/=]*)$/);
  if (!m) return null;
  const n = +m[2];
  if (!Number.isInteger(n) || n < 1 || n > MAX_PIECES) return null;
  return { tag: m[1], n, first: m[3] };
};
const piece = (id: string, tag: string, i: number) => `${id}.${tag}.${i}`;
const known = new Map<string, unknown>();
/** Every secret word this process has had in its hands. Some services repeat a key in their error messages. */
const words = new Set<string>();
function remember(v: any) {
  const add = (s: unknown, min = 6) => {
    if (typeof s !== "string" || s.length < min) return;
    for (const x of new Set([s, encodeURIComponent(s)])) {
      words.delete(x);
      words.add(x);
    }
  };
  add(v?.access);
  add(v?.refresh);
  add(v?.client?.secret);
  if (v?.url)
    try {
      const u = new URL(v.url);
      for (const x of u.searchParams.values()) add(x);
      for (const x of u.pathname.split("/")) add(decodeURIComponent(x), 16);
    } catch {}
  while (words.size > 400) words.delete(words.values().next().value!);
}
/** Text on its way out of the connections: to an agent, a window, the log or the database. Logins in it are blanked out. */
export const veil = (s: string): string => {
  for (const w of [...words].sort((a, b) => b.length - a.length)) if (s.includes(w)) s = s.replaceAll(w, "⟨key⟩");
  return s;
};
let line: Promise<unknown> = Promise.resolve();
/** One at a time: two changes at once would mix. */
const inLine = <T>(f: () => Promise<T>): Promise<T> => {
  const p = line.then(f, f);
  line = p.catch(() => {});
  return p;
};
async function read(id: string): Promise<string | null> {
  const raw = await store.get(id);
  if (raw === null) return null;
  const h = head(raw);
  if (!h) throw new Error("Stored login header is malformed");
  let s = h.first;
  for (let i = 1; i < h.n; i++) {
    const part = await store.get(piece(id, h.tag, i));
    if (part === null) throw new Error("Stored login is incomplete");
    s += part;
  }
  return s;
}
export const secret = <T = any>(id: string): Promise<T | null> =>
  known.has(id)
    ? Promise.resolve(known.get(id) as T)
    : inLine(async () => {
        const s = await read(clean(id));
        if (!s) return null;
        const v = JSON.parse(Buffer.from(s, "base64").toString("utf8"));
        remember(v);
        known.set(id, v);
        return v;
      });
async function write(id: string, v: unknown) {
  const s = Buffer.from(JSON.stringify(v)).toString("base64"),
    l = s.match(new RegExp(`.{1,${PIECE}}`, "g")) || [""],
    old = head(await store.get(clean(id))),
    tag = new Bun.CryptoHasher("sha256")
      .update(s + Math.random())
      .digest("hex")
      .slice(0, 12);
  for (let i = 1; i < l.length; i++) await store.set(piece(id, tag, i), l[i]);
  await store.set(id, `${tag}:${l.length}:${l[0]}`);
  if ((await read(id)) !== s) {
    await sleep(300);
    if ((await read(id)) !== s) throw new Error("The Mac's keychain did not take the login");
  }
  for (let i = 1; old && i < old.n; i++) await store.drop(piece(id, old.tag, i));
}
/** Stores a login. `still`: asked at the last moment, because the owner may have removed the connection meanwhile. */
export const keep = (id: string, v: unknown, still = () => true): Promise<boolean> =>
  inLine(async () => {
    remember(v);
    if (!still()) return false;
    await write(id, v);
    known.set(id, v);
    return true;
  });
/**
 * A login that was renewed. It takes the place of the one it was made from, and of no other: the owner may have signed in anew meanwhile.
 * The old one is used up, so the new one is good from now on, also when the keychain does not take it at this moment; then it is stored
 * later.
 */
export const renewed = (id: string, was: unknown, v: unknown): Promise<boolean> =>
  inLine(async () => {
    remember(v);
    if (known.get(id) !== was) return false;
    known.set(id, v);
    await write(id, v).catch((e) => later(id, v, 0, e));
    return true;
  });
const LATER = Number(process.env.BATON_KEEP_AGAIN) || 5000; // shorter in tests
function later(id: string, v: unknown, n: number, e: unknown) {
  log("a renewed login is not stored yet:", (e as Error).message);
  setTimeout(
    () =>
      inLine(async () => {
        if (known.get(id) === v) await write(id, v).catch((x) => later(id, v, n + 1, x));
      }),
    Math.min(600_000, LATER * 2 ** n),
  );
}
export const forget = (id: string): Promise<void> =>
  inLine(async () => {
    known.delete(clean(id));
    const old = head(await store.get(id).catch(() => null));
    await store.drop(id);
    for (let i = 1; old && i < old.n; i++) await store.drop(piece(id, old.tag, i));
  });
