import type { DiffFile } from "./types.ts";
import { countDiff, makeDiff } from "./tools.ts";
import { run } from "./util.ts";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
const MAX = 3_000_000;
const git = (cwd: string, a: string[], timeout = 12000) =>
  run(["git", "--no-optional-locks", "-c", "core.quotePath=false", "-C", cwd, ...a], { timeout, max: MAX });
export interface Changes {
  repo: string | null;
  branch?: string;
  ahead?: number;
  behind?: number;
  files: (DiffFile & { status: string })[];
  more?: number;
  /** The diff was too large to read completely; some files are listed without it. */ cut?: boolean;
}
/** Uncommitted work of the repository around a session. Read-only. */
export async function changes(cwd: string): Promise<Changes> {
  if (!existsSync(cwd)) return { repo: null, files: [] };
  const top = (await git(cwd, ["rev-parse", "--show-toplevel"])).out.trim();
  if (!top) return { repo: null, files: [] };
  const [st, df] = await Promise.all([
    git(top, ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"]),
    git(top, ["diff", "HEAD", "--no-color", "--no-ext-diff", "-U3"], 20000),
  ]);
  let branch = "",
    ahead = 0,
    behind = 0;
  const status = new Map<string, string>(),
    fresh: string[] = [];
  for (const l of st.out.split("\n")) {
    if (l.startsWith("# branch.head ")) branch = l.slice(14);
    else if (l.startsWith("# branch.ab ")) {
      const m = l.match(/\+(\d+) -(\d+)/);
      ahead = +(m?.[1] || 0);
      behind = +(m?.[2] || 0);
    } else if (l[0] === "1") {
      const p = l.split(" ");
      status.set(p.slice(8).join(" "), p[1].replace(/\./g, "")[0]);
    } else if (l[0] === "2") {
      const p = l.split(" ");
      status.set(p.slice(9).join(" ").split("\t")[0], "R");
    } else if (l[0] === "?") fresh.push(l.slice(2));
  }
  const files: Changes["files"] = [];
  for (const b of df.out.split(/^(?=diff --git )/m)) {
    if (!b.startsWith("diff --git")) continue;
    const p = b.match(/^\+\+\+ b\/(.+)$/m)?.[1] || b.match(/^--- a\/(.+)$/m)?.[1] || b.match(/^diff --git a\/.+ b\/(.+)$/m)?.[1] || "?";
    files.push({ ...countDiff(p, b), status: status.get(p) || "M" });
  }
  const shown = new Set(files.map((f) => f.path));
  for (const [path, st] of status) if (!shown.has(path)) files.push({ path, diff: "", add: 0, del: 0, status: st || "M" });
  for (const f of fresh.slice(0, 60)) {
    const p = join(top, f);
    let d: DiffFile = { path: f, diff: "", add: 0, del: 0 };
    try {
      const s = lstatSync(p); // a link may lead out of the repository; its target is not shown
      if (s.isFile() && s.size < 200_000) {
        const x = readFileSync(p);
        if (!x.subarray(0, 4000).includes(0)) d = makeDiff(f, "", x.toString("utf8"));
      }
    } catch {}
    files.push({ ...d, status: "?" });
  }
  return {
    repo: top,
    branch,
    ahead,
    behind,
    cut: df.cut || undefined,
    files: files.slice(0, 200),
    more: Math.max(0, files.length + Math.max(0, fresh.length - 60) - 200),
  };
}
const cache = new Map<string, { at: number; list: string[] }>();
/** Files for @-mentions. */
export async function findFiles(cwd: string, q: string): Promise<string[]> {
  let c = cache.get(cwd);
  if (!c || Date.now() - c.at > 60_000) {
    let r = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"], 6000);
    if (r.code)
      r = await run(["/usr/bin/find", ".", "-maxdepth", "4", "-type", "f", "-not", "-path", "*/.*", "-not", "-path", "*/node_modules/*"], {
        cwd,
        timeout: 5000,
        max: 2_000_000,
      });
    c = {
      at: Date.now(),
      list: r.out
        .split("\n")
        .filter(Boolean)
        .map((x) => x.replace(/^\.\//, ""))
        .slice(0, 40000),
    };
    cache.set(cwd, c);
    if (cache.size > 12) cache.delete(cache.keys().next().value!);
  }
  const n = q.toLowerCase();
  const score = (p: string) => {
    const l = p.toLowerCase(),
      b = l.slice(l.lastIndexOf("/") + 1),
      i = l.indexOf(n);
    if (!n) return 100 - p.split("/").length;
    if (b === n) return 1000;
    if (b.startsWith(n)) return 800 - p.length;
    if (b.includes(n)) return 600 - p.length;
    if (i >= 0) return 400 - p.length;
    let k = 0;
    for (const ch of l) if (ch === n[k]) k++;
    return k === n.length ? 100 - p.length / 4 : -1;
  };
  return c.list
    .map((p) => [score(p), p] as const)
    .filter((x) => x[0] > -1)
    .sort((a, b) => b[0] - a[0])
    .slice(0, 12)
    .map((x) => x[1]);
}
