import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "../core/api.ts";
import type { Sink } from "../core/driver.ts";

const home = mkdtempSync(join(tmpdir(), "baton-pi-"));
Object.assign(process.env, {
  HOME: home,
  BATON_DATA: home,
  BATON_SECRETS: join(home, "test-vault.json"),
  BATON_OPEN: join(home, "disabled"),
  BATON_SERVICES: "test",
  BATON_OVERLEAF: join(home, "disabled"),
});
const { PiDriver, scanPiMetas } = await import("../core/pi.ts");
const { openTerminalScript, userIdleState, sendDesktopNotification, IS_LINUX } = await import("../core/platform.ts");
const { Transcript } = await import("../core/transcript.ts");
const { loadAccounts, account } = await import("../core/config.ts");
const storage = await import("../core/db.ts");
const hub = await import("../core/hub.ts");
const remote = await import("../core/remote.ts");
loadAccounts();
storage.openDb(":memory:");
const { db } = storage;
afterAll(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

test("imported Pi sessions confer no desktop trust or phone folder access", async () => {
  const cwd = mkdtempSync(join(home, "project-"));
  db.query("INSERT INTO sessions(uid,account,id,cwd,origin,turns,created,updated) VALUES(?,?,?,?,?,1,1,1)")
    .run("pi:fixture", "pi", "fixture", cwd, "import");
  hub.loadAll();
  expect(hub.view("pi:fixture")?.origin).toBe("import");
  expect(hub.questions({ account: "pi", cwd, prompt: "" }).some((q) => q.key === `trust:${cwd}`)).toBe(true);
  const phone: Client = {
    kind: "phone", id: "device", subs: new Set(), terms: new Set(), send() {},
    device: { id: "device", name: "Phone", scope: "act", createdAt: 1, lastSeen: 1, push: null, details: false },
  };
  await expect(remote.run(phone, "folder", { path: cwd })).rejects.toThrow("Open a new folder");
});

test("Pi reconciliation distinguishes an unavailable directory from an empty one", async () => {
  const dir = mkdtempSync(join(home, "index-"));
  expect(await scanPiMetas(join(dir, "absent"))).toBeNull();
  expect(await scanPiMetas(dir)).toEqual([]);
  writeFileSync(join(dir, "one.jsonl"), 'null\n{"type":"session","id":"one"}\n');
  expect((await scanPiMetas(dir))?.map((s) => s.id)).toEqual(["one"]);
});

function scriptedPi(mode: string) {
  const bin = join(home, mode);
  writeFileSync(bin, `#!${process.execPath}
const emit = (v) => console.log(JSON.stringify(v));
for await (const line of console) {
  const { id, type } = JSON.parse(line);
  const reply = { type: "response", id, command: type, success: true };
  if (type === "get_state") {
    emit({ ...reply, id: "stray", success: false });
    emit({ ...reply, data: { sessionId: "${mode === "missing" ? "" : "native"}" } });
  } else if (type === "prompt") {
    emit({ ...reply, success: false });
    emit({ ...reply, success: false });
    emit({ type: "agent_end" });
  } else if (type === "set_model") {
    emit({ ...reply, command: "abort" });
  } else if (type === "set_thinking_level") {
    process.exit(1);
  } else emit(reply);
}
`, { mode: 0o700 });
  const ends: unknown[] = [];
  let nativeId: string | undefined;
  const sink: Sink = {
    items() {}, drop() {}, status() {}, pending() {}, caps() {}, limits() {}, exit() {},
    info: (v) => { nativeId = v.nativeId; },
    turnEnd: (v) => { ends.push(v); },
  };
  const driver = new PiDriver({ account: { ...account("pi")!, bin }, cwd: home, transcript: new Transcript(), sink });
  return { driver, ends, native: () => nativeId };
}

test("Pi refuses an invalid handshake and closes its process", async () => {
  const { driver } = scriptedPi("missing");
  await expect(driver.start()).rejects.toThrow("session ID");
  expect(driver.alive).toBe(false);
});

test("Pi correlates responses, rejects wrong commands and settles pending calls on exit", async () => {
  const { driver, ends, native } = scriptedPi("live");
  try {
    await driver.start();
    expect(native()).toBe("native");
    expect(await driver.configure({ model: "unqualified" })).toBe(false);
    await expect(driver.configure({ model: "local/synthetic" })).rejects.toThrow("set_model");
    await driver.send("hello", undefined, "user");
    await driver.interrupt();
    expect(ends).toEqual([{ error: "Pi rejected the prompt" }]);
    await expect(driver.configure({ effort: "low" })).rejects.toThrow("exited");
  } finally {
    await driver.close();
  }
});

test("Linux terminal scripts reject path components and existing files", async () => {
  const spec = { dir: home, name: "../outside", cwd: home, body: "exit 0" };
  const never = async (): Promise<never> => {
    throw new Error("unexpected launch");
  };
  await expect(openTerminalScript(spec, never, () => null)).rejects.toThrow("Invalid script name");
  if (IS_LINUX) {
    writeFileSync(join(home, "used.sh"), "");
    await expect(openTerminalScript({ ...spec, name: "used" }, never, () => null)).rejects.toThrow("EEXIST");
  }
});

test.skipIf(!IS_LINUX)("Linux notifications treat arguments as text and idle checks preserve lock state", async () => {
  const calls: string[][] = [];
  const run = async (cmd: string[]) => {
    calls.push(cmd);
    const out = cmd[0].endsWith("/loginctl") ? "Active=yes\nLockedHint=yes\nIdleHint=yes\n" : "0";
    return { code: 0, out, err: "", timedOut: false, cut: false };
  };
  await sendDesktopNotification("--help", "<i>task</i> & text", "", run);
  if (calls.length) expect(calls[0].slice(-3)).toEqual(["--", "--help", "&lt;i&gt;task&lt;/i&gt; &amp; text"]);
  expect((await userIdleState(run)).active).toBe(false);
});
