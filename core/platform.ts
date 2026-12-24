// Cross-platform OS boundary. Keeps Darwin behavior identical while providing clean Linux equivalents.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

export const IS_MAC = process.platform === "darwin";
export const IS_LINUX = process.platform === "linux";

const HOME = homedir();
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Data directory for Baton's own state (DB, prefs, logs, sockets metadata). Never touches provider folders. */
export function dataDir(): string {
  if (process.env.BATON_DATA) return process.env.BATON_DATA;
  if (IS_MAC) return join(HOME, "Library/Application Support/Baton");
  if (IS_LINUX) {
    const xdg = process.env.XDG_DATA_HOME;
    const base = xdg && isAbsolute(xdg) ? xdg : join(HOME, ".local/share");
    return join(base, "baton");
  }
  return join(HOME, ".local/share/baton");
}

/** Allowed filesystem roots for safePath() (open/reveal). */
export function safeRoots(): readonly string[] {
  if (IS_MAC) return [HOME, "/private/tmp", "/Volumes"];
  if (IS_LINUX) {
    let user = process.env.USER || "";
    try {
      user ||= userInfo().username;
    } catch {}
    const roots = [HOME, "/tmp"];
    if (user) {
      for (const p of [`/run/media/${user}`, `/media/${user}`]) if (existsSync(p)) roots.push(p);
    }
    return roots;
  }
  return [HOME, "/tmp"];
}

export type RunFn = (
  cmd: string[],
  o?: { cwd?: string; env?: Record<string, string>; timeout?: number; max?: number; stdin?: string },
) => Promise<{ code: number; out: string; err: string; timedOut: boolean; cut: boolean }>;

/** Preferred interactive shell for PTYs and login PATH discovery. */
export function interactiveShell(): string[] {
  if (IS_MAC) return ["/bin/zsh", "-il"];
  let shell = process.env.SHELL || "";
  if (!isAbsolute(shell) || !existsSync(shell)) {
    try {
      const s = userInfo().shell;
      if (s && isAbsolute(s) && existsSync(s)) shell = s;
    } catch {}
  }
  if (!shell || !existsSync(shell)) shell = ["/bin/zsh", "/bin/bash", "/usr/bin/bash", "/bin/sh"].find((p) => existsSync(p)) || "/bin/sh";
  const base = shell.split("/").pop() || "";
  if (base === "sh" || base === "dash") return [shell, "-i"];
  return [shell, "-i", "-l"];
}

/** Base PATH entries appended after login shell discovery. */
export function basePathEntries(): string[] {
  return IS_MAC
    ? ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", join(HOME, ".local/bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    : [
        join(HOME, ".local/bin"),
        join(HOME, ".bun/bin"),
        join(HOME, ".opencode/bin"),
        "/usr/local/bin",
        "/usr/local/sbin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
      ];
}

/** Discover the user's login shell PATH once. */
export async function loginShellPath(run: RunFn): Promise<string[]> {
  const base = basePathEntries();
  if (IS_MAC) {
    const r = await run(["/bin/zsh", "-ilc", "print -r -- __BATON__$PATH"], {
      env: { HOME, USER: process.env.USER || "", SHELL: "/bin/zsh", TERM: "dumb", PATH: base.join(":") },
      timeout: 6000,
    });
    const m = r.out.match(/__BATON__(.+)/);
    return [...new Set([...(m ? m[1].trim().split(":") : []), ...base].filter(Boolean))];
  }
  const [shell] = interactiveShell();
  const name = shell.split("/").pop() || "";
  const args =
    name === "fish"
      ? [shell, "-ilc", "printf '__BATON__%s\\n' (string join : $PATH)"]
      : name === "sh" || name === "dash"
        ? [shell, "-lc", "printf '__BATON__%s\\n' \"$PATH\""]
        : [shell, "-ilc", "printf '__BATON__%s\\n' \"$PATH\""];
  const r = await run(args, {
    env: { HOME, USER: process.env.USER || "", SHELL: shell, TERM: "dumb", PATH: base.join(":") },
    timeout: 6000,
  });
  const m = r.out.match(/__BATON__(.+)/);
  const discovered = (m ? m[1].trim().split(":") : []).filter((p) => isAbsolute(p));
  return [...new Set([...discovered, ...base].filter(Boolean))];
}

/** Open an external URL in the user's browser (honors BATON_OPEN exclusively when set). */
export async function openUrl(url: string, run: RunFn): Promise<{ code: number; err: string }> {
  const bin = process.env.BATON_OPEN || (IS_MAC ? "/usr/bin/open" : "/usr/bin/xdg-open");
  const r = await run([bin, url]);
  return { code: r.code, err: r.err };
}

/** Open a safe local file with the desktop handler. */
export async function openFile(path: string, run: RunFn): Promise<{ code: number; err: string }> {
  const bin = process.env.BATON_OPEN || (IS_MAC ? "/usr/bin/open" : "/usr/bin/xdg-open");
  const r = await run([bin, path]);
  return { code: r.code, err: r.err };
}

/** Reveal a file in Finder / the Linux file manager without executing it. */
export async function revealPath(path: string, run: RunFn): Promise<{ code: number; err: string }> {
  if (IS_MAC) {
    const r = await run(["/usr/bin/open", "-R", path]);
    return { code: r.code, err: r.err };
  }
  if (IS_LINUX) {
    // Prefer org.freedesktop.FileManager1.ShowItems via dbus-send when available.
    if (existsSync("/usr/bin/dbus-send") && (process.env.DBUS_SESSION_BUS_ADDRESS || process.env.XDG_RUNTIME_DIR)) {
      const uri = pathToFileURL(path).href;
      const r = await run(
        [
          "/usr/bin/dbus-send",
          "--session",
          "--dest=org.freedesktop.FileManager1",
          "--type=method_call",
          "/org/freedesktop/FileManager1",
          "org.freedesktop.FileManager1.ShowItems",
          `array:string:${uri}`,
          "string:",
        ],
        { timeout: 5000 },
      );
      if (r.code === 0) return { code: 0, err: "" };
    }
    // Fallback: open containing folder only (never the file itself).
    const r = await run([process.env.BATON_OPEN || "/usr/bin/xdg-open", dirname(path)], { timeout: 5000 });
    return { code: r.code, err: r.err };
  }
  return { code: 127, err: "Unsupported platform" };
}

const LINUX_TERMINALS: { bin: string; args: (cmd: string) => string[] }[] = [
  { bin: "xdg-terminal-exec", args: (f) => ["--", f] },
  { bin: "kitty", args: (f) => [f] },
  { bin: "alacritty", args: (f) => ["-e", f] },
  { bin: "wezterm", args: (f) => ["start", "--", f] },
  { bin: "foot", args: (f) => [f] },
  { bin: "ghostty", args: (f) => ["-e", f] },
  { bin: "gnome-terminal", args: (f) => ["--", f] },
  { bin: "konsole", args: (f) => ["-e", f] },
  { bin: "xfce4-terminal", args: (f) => ["-e", f] },
  { bin: "xterm", args: (f) => ["-e", f] },
];

/** Launch a standalone terminal window running a self-cleaning private script. */
export async function openTerminalScript(
  spec: {
    dir: string;
    name: string;
    cwd: string;
    body: string;
  },
  run: RunFn,
  findBin: (name: string) => string | null,
): Promise<void> {
  if (!existsSync(spec.dir)) mkdirSync(spec.dir, { recursive: true, mode: 0o700 });
  const suffix = IS_MAC ? ".command" : ".sh";
  const file = join(spec.dir, `${spec.name}${suffix}`);
  const dropEnv = IS_MAC
    ? `#!/bin/zsh -l\nzmodload zsh/parameter\nfor v in \${(k)parameters}; do [[ $v == (ANTHROPIC_*|CLAUDE_CODE_*|CLAUDECODE|OPENAI_*|CODEX_*|GEMINI_*|GOOGLE_API*|GOOGLE_GENAI*|DEEPSEEK_*|OPENROUTER_*|MISTRAL_*|XAI_*|AI_GATEWAY*) ]] && unset $v; done\n`
    : `#!/bin/sh\nfor v in $(env | cut -d= -f1); do case "$v" in ANTHROPIC_*|CLAUDE_*|CLAUDECODE|OPENAI_*|CODEX_*|GEMINI_*|GOOGLE_API*|GOOGLE_GENAI*|DEEPSEEK_*|OPENROUTER_*|MISTRAL_*|XAI_*|AI_GATEWAY*|LD_*|BASH_FUNC_*) unset "$v" ;; esac; done\ntrap 'rm -f -- ${shq(file)}' EXIT\n`;
  writeFileSync(file, `${dropEnv}cd ${shq(spec.cwd)} || exit 1\nclear\n${spec.body}\n`, { mode: 0o700 });
  if (IS_MAC) {
    const r = await run(["/usr/bin/open", "-a", "Terminal", file]);
    if (r.code) throw new Error("Terminal could not be opened");
    return;
  }
  if (IS_LINUX) {
    const candidates: { path: string; args: (f: string) => string[] }[] = [];
    if (process.env.TERMINAL) {
      const p = findBin(process.env.TERMINAL);
      if (p) candidates.push({ path: p, args: (f) => ["-e", f] });
    }
    for (const t of LINUX_TERMINALS) {
      const p = findBin(t.bin);
      if (p) candidates.push({ path: p, args: t.args });
    }
    for (const c of candidates) {
      try {
        Bun.spawn([c.path, ...c.args(file)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
        return;
      } catch {}
    }
    try {
      rmSync(file, { force: true });
    } catch {}
    throw new Error("No terminal emulator found (tried $TERMINAL, kitty, alacritty, wezterm, gnome-terminal, konsole, xterm)");
  }
  throw new Error("Unsupported platform");
}

/** Sleep inhibitor handle (caffeinate on macOS, systemd-inhibit on Linux). */
export function inhibitSleep(): { kill(): void } | null {
  try {
    if (IS_MAC) {
      return Bun.spawn(["/usr/bin/caffeinate", "-s", "-w", String(process.pid)], { stdout: "ignore", stderr: "ignore" });
    }
    if (IS_LINUX && existsSync("/usr/bin/systemd-inhibit")) {
      // Closing stdin ends /usr/bin/cat and releases the sleep inhibitor cleanly on exit or crash.
      const p = Bun.spawn(
        ["/usr/bin/systemd-inhibit", "--what=sleep", "--mode=block", "--who=Baton", "--why=Working", "/usr/bin/cat"],
        { stdin: "pipe", stdout: "ignore", stderr: "ignore" },
      );
      return {
        kill() {
          try {
            p.stdin?.end();
          } catch {}
          try {
            p.kill();
          } catch {}
        },
      };
    }
  } catch {}
  return null;
}

/** Send a desktop notification when no native shell window is connected. */
export async function sendDesktopNotification(title: string, body: string, subtitle: string, run: RunFn): Promise<void> {
  if (IS_MAC) {
    await run([
      "/usr/bin/osascript",
      "-e",
      "on run a",
      "-e",
      "display notification (item 2 of a) with title (item 1 of a) subtitle (item 3 of a)",
      "-e",
      "end run",
      title,
      body || "Open Baton to see it",
      subtitle,
    ]);
    return;
  }
  if (IS_LINUX && existsSync("/usr/bin/notify-send")) {
    await run(["/usr/bin/notify-send", "-a", "Baton", `${title}${subtitle ? ` (${subtitle})` : ""}`, body || "Open Baton to see it"], {
      timeout: 4000,
    });
  }
}

/** Determine whether the owner is actively at the desktop (idle < 180s and unlocked). */
export async function userIdleState(
  run: RunFn,
  idleSecondsThreshold = 180,
): Promise<{ locked: boolean | null; idleSeconds: number | null; active: boolean | null }> {
  if (IS_MAC) {
    const [lock, idle] = await Promise.all([
      run(["/usr/sbin/ioreg", "-n", "Root", "-d1"], { timeout: 3000 }),
      run(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-r", "-k", "HIDIdleTime", "-d", "1"], { timeout: 3000 }),
    ]);
    const locked = /"IOConsoleLocked" = Yes/.test(lock.out);
    const secs = Number(idle.out.match(/"HIDIdleTime" = (\d+)/)?.[1] ?? 0) / 1e9;
    return { locked, idleSeconds: secs, active: !locked && secs < idleSecondsThreshold };
  }
  if (IS_LINUX) {
    let locked: boolean | null = null;
    let idleSeconds: number | null = null;
    if (existsSync("/usr/bin/loginctl")) {
      const r = await run(
        ["/usr/bin/loginctl", "show-session", "self", "-p", "Active", "-p", "LockedHint", "-p", "IdleHint", "-p", "IdleSinceHintMonotonic"],
        { timeout: 3000 },
      );
      if (r.code === 0 && r.out.includes("=")) {
        const kv = Object.fromEntries(
          r.out
            .trim()
            .split("\n")
            .map((l) => {
              const i = l.indexOf("=");
              return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : ["", ""];
            }),
        );
        if (kv.LockedHint === "yes") locked = true;
        else if (kv.LockedHint === "no") locked = false;
        if (kv.Active === "no") return { locked: locked ?? true, idleSeconds, active: false };
        if (kv.IdleHint === "yes") idleSeconds = idleSecondsThreshold;
      }
    }
    // Sway/Wayland idle/lock detection (if swaymsg is available) alongside loginctl.
    if (process.env.SWAYSOCK && existsSync("/usr/bin/swaymsg")) {
      const r = await run(["/usr/bin/swaymsg", "-t", "get_seats", "-r"], { timeout: 2000 });
      if (r.code === 0) {
        try {
          const seats = JSON.parse(r.out);
          if (Array.isArray(seats) && seats.length > 0) {
            // Note: swaymsg confirms an active Sway session; lock/idle still come from loginctl/LockedHint.
          }
        } catch {}
      }
    }
    // X11 idle time (milliseconds) via xprintidle if installed and not running pure Wayland.
    if (process.env.DISPLAY && process.env.XDG_SESSION_TYPE !== "wayland" && existsSync("/usr/bin/xprintidle")) {
      const r = await run(["/usr/bin/xprintidle"], { timeout: 2000 });
      const ms = Number(r.out.trim());
      if (r.code === 0 && Number.isFinite(ms) && ms >= 0) idleSeconds = ms / 1000;
    }
    // Fallback: if we have no idle/lock reading at all on Linux, assume away so phone alerts aren't suppressed.
    if (locked === true) return { locked: true, idleSeconds, active: false };
    if (idleSeconds === null && locked === null) return { locked: null, idleSeconds: null, active: false };
    const active = idleSeconds === null ? true : idleSeconds < idleSecondsThreshold;
    return { locked, idleSeconds, active };
  }
  return { locked: null, idleSeconds: null, active: false };
}
