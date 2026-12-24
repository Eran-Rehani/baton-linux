import { homedir, userInfo } from "node:os";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataDir, loginShellPath } from "./platform.ts";

export const HOME = homedir();
export const DATA = dataDir();
export const expand = (p: string) => (p === "~" ? HOME : p.startsWith("~/") ? join(HOME, p.slice(2)) : p);
export const tilde = (p: string) => (p === HOME ? "~" : p.startsWith(HOME + "/") ? "~" + p.slice(HOME.length) : p);
export const now = () => Date.now();
export const rid = (n = 10) =>
  Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join("");
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** "20:01", or with the day when it is another one. For the owner's eyes. */
export const clock = (t: number) => {
  const d = new Date(t),
    time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `${d.toDateString() === new Date().toDateString() ? "at" : d.toLocaleDateString("en-GB", { weekday: "long" }) + " at"} ${time}`;
};
export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
export const oneLine = (s: string, n = 160) => clip(s.replace(/\s+/g, " ").trim(), n);
/** True when `path` is `root` or inside it. */
export const within = (path: string, root: string) => {
  const r = expand(root).replace(/\/+$/, "");
  return path === r || path.startsWith(r + "/");
};

export function ensureDir(p: string) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true, mode: 0o700 });
  return p;
}
export function readJson<T = any>(p: string): T | null {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}
export function writeJson(p: string, v: unknown, mode = 0o600) {
  ensureDir(dirname(p));
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 1), { mode });
  renameSync(tmp, p);
  try {
    chmodSync(p, mode);
  } catch {}
}
const LOG = join(DATA, "logs/core.log");
export function log(...a: unknown[]) {
  const line = `${new Date().toISOString()} ${a.map((x) => (x instanceof Error ? x.stack || x.message : typeof x === "string" ? x : JSON.stringify(x))).join(" ")}\n`;
  try {
    ensureDir(dirname(LOG));
    if (existsSync(LOG) && statSync(LOG).size > 2_000_000) renameSync(LOG, LOG + ".1");
    appendFileSync(LOG, line, { mode: 0o600 });
  } catch {}
  if (process.env.BATON_VERBOSE) process.stderr.write(line);
}
/** Run a command with a hard timeout. Never throws. */
export async function run(
  cmd: string[],
  o: { cwd?: string; env?: Record<string, string>; timeout?: number; max?: number; stdin?: string } = {},
) {
  try {
    const p = Bun.spawn(cmd, {
      cwd: o.cwd,
      env: o.env ?? agentEnv(),
      stdin: o.stdin != null ? new Blob([o.stdin]) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false,
      cut = false;
    const readers = [p.stdout.getReader(), p.stderr.getReader()];
    let enough = () => {};
    const over = new Promise<{ done: true; value: undefined }>((ok) => (enough = () => ok({ done: true, value: undefined })));
    const t = setTimeout(() => {
      timedOut = true;
      p.kill("SIGKILL");
      enough(); // a child of the child may hold the pipes open; it is not waited for
    }, o.timeout ?? 15000);
    // What a program has written can be read as soon as it has ended. Something it left running in the background is not waited for.
    p.exited.then(() => setTimeout(enough, 1500));
    /** Reads up to the limit, then lets the rest go without keeping it. */
    const read = async (r: (typeof readers)[number], max: number) => {
      const l: Uint8Array[] = [];
      for (let n = 0; ;) {
        const x = await Promise.race([r.read().catch(() => ({ done: true as const, value: undefined })), over]);
        if (x.done || !x.value) break;
        if (n < max) l.push(x.value);
        n += x.value.length;
        if (n >= max && max !== Infinity) {
          cut = true;
          p.kill();
          enough();
          break;
        }
      }
      return Buffer.concat(l).toString("utf8");
    };
    const [out, err] = await Promise.all([read(readers[0], o.max ?? Infinity), read(readers[1], 200_000)]);
    const code = timedOut ? 124 : cut ? 0 : await Promise.race([p.exited, sleep(3000).then(() => 124)]);
    clearTimeout(t);
    for (const r of readers) r.cancel().catch(() => {});
    return { code, out: o.max ? out.slice(0, o.max) : out, err: err.slice(0, 20000), timedOut, cut };
  } catch (e: any) {
    return { code: 127, out: "", err: String(e?.message || e), timedOut: false, cut: false };
  }
}

// ---------------------------------------------------------------- environment for agent processes
let loginPath = process.env.PATH || "/usr/bin:/bin";
/** Apps opened from Finder get a bare PATH. Ask the login shell once, as editors do. */
export async function loadLoginPath() {
  const parts = await loginShellPath(run);
  loginPath = [...new Set(parts.filter(Boolean))].join(":");
}
/**
 * Clean environment for every agent. API keys and gateway overrides are dropped on purpose: with them a CLI would bill an
 * API account instead of using the signed-in subscription. Variables of an enclosing Claude Code session are dropped too.
 */
export function agentEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const drop =
    /^(ANTHROPIC_|CLAUDE|OPENAI_|CODEX_|GEMINI_|GOOGLE_API|GOOGLE_GENAI|DEEPSEEK_|OPENROUTER_|MISTRAL_|XAI_|AZURE_OPENAI_|GROQ_|COHERE_|TOGETHER_|FIREWORKS_|HF_TOKEN|HUGGINGFACE_|PERPLEXITY_|DASHSCOPE_|AI_GATEWAY|BATON_|npm_|BUN_|DYLD_|LD_|BASH_FUNC_)/;
  for (const [k, v] of Object.entries(process.env)) if (v != null && !drop.test(k)) out[k] = v;
  out.PATH = loginPath;
  out.HOME = HOME;
  out.USER ||= userInfo().username;
  out.LOGNAME ||= out.USER; // Claude Code looks up its login by user name
  out.TERM = out.TERM || "xterm-256color";
  out.LANG = out.LANG || "en_US.UTF-8";
  for (const [k, v] of Object.entries(extra))
    if (v === undefined) delete out[k];
    else out[k] = v;
  return out;
}
export function which(bin: string): string | null {
  const b = expand(bin);
  if (b.startsWith("/")) return existsSync(b) ? b : null;
  for (const d of loginPath.split(":")) if (d && existsSync(join(d, b))) return join(d, b);
  return null;
}
/** Resolve a Baton-owned native helper strictly from trusted install directories (never arbitrary PATH). */
export function trustedHelper(name: string): string | null {
  if (!/^[a-z0-9-]+$/.test(name)) return null;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  const candidates = [join(dirname(process.execPath), name), join(HOME, ".local/bin", name)];
  for (const p of candidates) {
    try {
      const s = lstatSync(p);
      if (!s.isFile() || s.isSymbolicLink()) continue;
      if (uid !== null && s.uid !== uid) continue;
      if ((s.mode & 0o022) !== 0) continue; // refuse group/world-writable binaries
      if ((s.mode & 0o111) === 0) continue;
      return p;
    } catch {}
  }
  return null;
}
/** How a link in an agent's text may be opened. Bundles, scripts and anything executable are only shown in Finder. */
export function openMode(path: string, s: { isDirectory(): boolean; mode: number }): "open" | "reveal" {
  if (s.isDirectory()) return /\.[A-Za-z][A-Za-z0-9]{0,19}$/.test(path.replace(/\/+$/, "")) ? "reveal" : "open";
  return s.mode & 0o111 ||
    !/\.(md|markdown|txt|log|csv|tsv|json|jsonl|ya?ml|toml|tex|bib|pdf|png|jpe?g|gif|webp|heic|tiff?|svg|mp4|mov|docx?|xlsx?|pptx?|html?|css|m?[jt]sx?|c|h|cc|cpp|hpp|m|mm|metal|swift|f90|f|rs|go|java|ipynb|dat|nml|ini|cfg|conf|diff|patch)$/i.test(
      path,
    )
    ? "reveal"
    : "open";
}
/** Share one running call between callers. The slot is cleared when it settles, also when it settles at once. */
export function shared<T>() {
  let p: Promise<T> | null = null;
  return (f: () => Promise<T>): Promise<T> => {
    if (p) return p;
    const q = (p = (async () => {
      await null;
      return f();
    })());
    q.then(
      () => {
        if (p === q) p = null;
      },
      () => {
        if (p === q) p = null;
      },
    );
    return q;
  };
}
/** An independent copy. A slice of a huge string keeps the whole original in memory. */
export const own = (s: string) => (s.length > 1500 ? Buffer.from(s).toString("utf8") : s);
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
};

/** Split a byte stream into JSON lines. Linear also for replies of 100 MB on one line. */
export async function jsonLines(stream: ReadableStream<Uint8Array>, on: (v: any) => void, onRaw?: (s: string) => void) {
  let parts: Uint8Array[] = [];
  for await (const chunk of stream as any as AsyncIterable<Uint8Array>) {
    let s = 0,
      i: number;
    while ((i = chunk.indexOf(10, s)) >= 0) {
      const seg = chunk.subarray(s, i),
        b = parts.length ? Buffer.concat([...parts, seg]) : Buffer.from(seg.buffer, seg.byteOffset, seg.byteLength);
      parts = [];
      s = i + 1;
      if (!b.length) continue;
      const line = b.toString("utf8");
      let v: any;
      try {
        v = JSON.parse(line);
      } catch {
        onRaw?.(line);
        continue;
      }
      try {
        on(v);
      } catch (e) {
        log("handler error", e as Error);
      }
    }
    if (s < chunk.length) parts.push(chunk.slice(s));
  }
}
