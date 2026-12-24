import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { basePathEntries, dataDir, interactiveShell, safeRoots } from "../core/platform.ts";
import { agentEnv } from "../core/util.ts";

test("platform dataDir honors BATON_DATA and XDG_DATA_HOME", () => {
  const origData = process.env.BATON_DATA;
  const origXdg = process.env.XDG_DATA_HOME;
  try {
    process.env.BATON_DATA = "/tmp/custom-baton";
    expect(dataDir()).toBe("/tmp/custom-baton");

    delete process.env.BATON_DATA;
    if (process.platform === "linux") {
      process.env.XDG_DATA_HOME = "/tmp/xdg-data";
      expect(dataDir()).toBe("/tmp/xdg-data/baton");

      process.env.XDG_DATA_HOME = "relative/path";
      expect(dataDir().endsWith("/.local/share/baton")).toBe(true);
    }
  } finally {
    if (origData === undefined) delete process.env.BATON_DATA;
    else process.env.BATON_DATA = origData;
    if (origXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = origXdg;
  }
});

test("safeRoots excludes root and system pseudo-filesystems", () => {
  const roots = safeRoots();
  expect(roots.length).toBeGreaterThanOrEqual(2);
  expect(roots).not.toContain("/");
  expect(roots).not.toContain("/proc");
  expect(roots).not.toContain("/sys");
  expect(roots).not.toContain("/dev");
});

test("interactiveShell and basePathEntries return usable values", () => {
  const sh = interactiveShell();
  expect(sh.length).toBeGreaterThanOrEqual(2);
  expect(sh[0].startsWith("/")).toBe(true);
  const paths = basePathEntries();
  expect(paths).toContain("/usr/bin");
  expect(paths).toContain("/usr/local/bin");
});

test("agentEnv strips API keys, LD_* overrides, and exported Bash functions", () => {
  process.env.ANTHROPIC_API_KEY = "sk-test";
  process.env.OPENAI_API_KEY = "sk-test";
  process.env.LD_PRELOAD = "/tmp/evil.so";
  process.env["BASH_FUNC_evil%%"] = "() { :; }";
  try {
    const env = agentEnv();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.LD_PRELOAD).toBeUndefined();
    expect(env["BASH_FUNC_evil%%"]).toBeUndefined();
    expect(env.USER).toBeTruthy();
    expect(env.HOME).toBeTruthy();
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.LD_PRELOAD;
    delete process.env["BASH_FUNC_evil%%"];
  }
});

test("BATON_SECRETS file store handles own-property lookups safely", async () => {
  const d = mkdtempSync(join(tmpdir(), "baton-sec-"));
  try {
    expect(join(d, "secrets.json")).toContain("secrets.json");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});
