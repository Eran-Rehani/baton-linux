// The third review: reserve, stops, queues, watched jobs, notices, timers, processes and copies.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { codexLog, codexOn } from "./fake-codex.ts";
import { fakeSsh } from "./fake-ssh.ts";
import { S, call, data, down, events, extra, has, home, idle, items, start, th, until, up } from "./harness.ts";

beforeAll(async () => {
  codexOn(home, data);
  Object.assign(extra, fakeSsh(home));
  await up();
}, 15000);
afterAll(down);
const reserve = (five: number, id = "openai-plus") => call("prefs", { reserve: { [id]: { week: 0, five } } }),
  asked = (p: Promise<any>) =>
    p.then(
      () => [],
      (e: any) => e.v?.confirm ?? e.message,
    ),
  log = () => codexLog(home);

describe("reserve", () => {
  test("Codex's own reading stops the turn that crosses the floor", async () => {
    await reserve(20);
    const u = await start("openai-plus", "long limits85");
    await until(() => events.some((e) => e.t === "notify" && e.uid === u && e.body.includes("reserve")));
    await idle(u);
    expect(log()).toContain("interrupted");
    expect((await items(u)).filter((i) => i.text === "Stopped at your reserve")).toHaveLength(1);
    const q = (await call("boot")).quotas.find((x: any) => x.account === "openai-plus");
    expect(q.windows.map((w: any) => w.used)).toEqual([85, 10]); // the reading of another limit is not mixed in
  });
  test("branch, send back, answer and compare can be confirmed; nothing starts before the answer", async () => {
    const cx = [...S.values()].find((s) => s.account === "openai-plus")!,
      before = S.size;
    expect(await asked(call("branch", { uid: cx.uid, prompt: "x" }))).toHaveLength(1);
    const plain = await call("branch", { uid: cx.uid }); // without a message nothing is used, so nothing is asked
    expect(plain).toStartWith("openai-plus:");
    const c = await call("crosscheck", { uid: cx.uid, account: "claude-1" });
    await until(() => S.get(c)?.status === "idle" && S.get(c)?.path);
    expect(await asked(call("sendBack", { uid: c }))).toHaveLength(1);
    const members = [{ account: "claude-1" }, { account: "openai-plus" }],
      n = (await call("boot")).sessions.length,
      ask = await asked(call("ensemble", { prompt: "compare", cwd: th, isolate: false, members }));
    expect(ask).toHaveLength(1);
    await Bun.sleep(100);
    expect((await call("boot")).sessions.length).toBe(n);
    const e = await call("ensemble", { prompt: "compare", cwd: th, isolate: false, members, confirm: ask.map((a: any) => a.key) });
    expect(e.errors).toEqual([]);
    expect(S.size).toBeGreaterThan(before);
    expect(await asked(call("sendBack", { uid: c }))).toEqual([]); // one yes holds until the window ends
    await call("interrupt", { uid: cx.uid });
    await idle(cx.uid);
  }, 15000);
  test("messages behind a stopped turn become scheduled ones, and an idle session is not work", async () => {
    await reserve(0);
    const u = await start("claude-1", "long job");
    await until(() => S.get(u)?.status === "working");
    await call("send", { uid: u, text: "and then this", mode: "queue" });
    await reserve(70, "claude-1"); // the turn itself reported 67 % left
    await idle(u);
    await until(() => !S.get(u)?.queue.length);
    const t = (await call("boot")).triggers.find((x: any) => x.do.uid === u && !x.goOn);
    expect(t).toMatchObject({ state: "armed", label: "and then this", when: { type: "time" } });
    expect(t.dueAt).toBeGreaterThan(Date.now() + 60_000);
    expect((await call("status")).working).toEqual([]);
    await call("cancelTrigger", { id: t.id });
    await reserve(0);
  }, 15000);
});
describe("stopping", () => {
  test("Stop before the turn has a name still stops it", async () => {
    const u = await start("openai-plus", "short one");
    await has(u, "You said short one");
    writeFileSync(join(home, "slow-turn-start"), "500");
    const n = log().split("interrupted").length;
    const sent = call("send", { uid: u, text: "long B" });
    await Bun.sleep(150);
    await call("interrupt", { uid: u });
    rmSync(join(home, "slow-turn-start"));
    await sent;
    await until(() => log().split("interrupted").length > n);
    await idle(u);
    await call("send", { uid: u, text: "after it" }); // and only that one
    await has(u, "You said after it");
  });
  test("Stop on an idle session leaves it idle", async () => {
    const u = await start("claude-2", "quick");
    await has(u, "You said quick");
    await call("interrupt", { uid: u });
    await Bun.sleep(200);
    expect(S.get(u).status).toBe("idle");
  });
  test("an agent with a timer of its own is not put to sleep and keeps the core", async () => {
    const u = await start("claude-1", "background work");
    await until(() => S.get(u)?.timers?.length === 1, 8000);
    expect((await call("status")).timers).toBeGreaterThan(0);
  }, 12000);
});
describe("watched jobs", () => {
  const sq = join(home, "cluster-bin/squeue"),
    more = join(home, "more-jobs"),
    ended = join(home, "ended"),
    line = (id: string, state = "RUNNING", name = "run " + id) =>
      `${id}|${name}|${state}|gpu-two|0:10|10:00:00|1|1G|gpu:a100:1|gpu-two-01|/x\n`,
    told = () => events.filter((e) => e.t === "notify" && e.kind === "job").map((e) => `${e.title}: ${e.body}`),
    look = async () => {
      await Bun.sleep(3050);
      const t = Date.now();
      await call("machines", { force: true, id: "cluster" });
      for (;;) {
        const m = (await call("boot")).machines.find((x: any) => x.id === "cluster");
        if (m.at >= t && !m.busy) break;
        await Bun.sleep(40);
      }
      await Bun.sleep(400); // the accounting is asked about each job that is gone
    },
    state = (id: string, s: string) => writeFileSync(join(home, `state-${id}`), s);
  test("no answer, a gap or a started array is not an end; every real end is told once and rightly", async () => {
    const good = readFileSync(sq, "utf8");
    writeFileSync(more, ["200", "50", "500", "600"].map((x) => line(x)).join("") + line("400_[1-10%2]", "PENDING"));
    await look();
    for (const job of ["200", "50", "500", "600", "400_[1-10%2]"]) await call("machineWatch", { id: "cluster", job, on: true });
    writeFileSync(sq, "#!/bin/sh\necho 'Unable to contact slurm controller' >&2\nexit 1\n");
    await look();
    expect(told()).toEqual([]);
    expect((await call("boot")).machines.find((m: any) => m.id === "cluster").jobs.length).toBeGreaterThan(5); // the last list stays
    writeFileSync(sq, good);
    // 50 failed long ago and fell off the list, 500 was preempted, 600 left the queue but the accounting still says RUNNING
    writeFileSync(more, line("200") + line("400_1") + line("400_[2-10%2]", "PENDING"));
    writeFileSync(ended, "500|run 500|PREEMPTED|01:00:00|2026-12-23T10:00:00|gpu-two|/x\n");
    state("50", "TIMEOUT");
    state("600", "RUNNING");
    state("400", "COMPLETED\nRUNNING\nPENDING");
    await look();
    expect(told().sort()).toEqual(["run 50: failed", "run 500: failed"].sort());
    writeFileSync(more, line("200"));
    state("600", "COMPLETED");
    state("400", "COMPLETED\nCOMPLETED\nCOMPLETED");
    await look();
    expect(told().sort()).toEqual(["run 400_[1-10%2]: finished", "run 50: failed", "run 500: failed", "run 600: finished"].sort());
    expect((await call("boot")).watches.map((w: any) => w.id)).toEqual(["200"]);
    await call("machineWatch", { id: "cluster", job: "200", on: false });
  }, 30000);
  test("closed also when the word stands behind a space in the name", async () => {
    const said = (m: string) => call(m, { id: "cluster", job: "106" }).then(JSON.stringify, (e: any) => e.message);
    expect(JSON.parse((await said("machineJob")) as string).closed).toBe(true);
    expect(await said("machineLog")).toBe("Closed until these results are scored");
    expect(await said("machineCancel")).toContain("closed study");
    expect(await call("machineFiles", { id: "cluster", path: "~/ſealed-runs" }).catch((e: any) => e.message)).toBe(
      "Closed until these results are scored",
    );
  });
  test("two copies of the same name at once are two files, and a broken one leaves nothing", async () => {
    const r = await Promise.all([1, 2].map(() => call("machineFetch", { id: "cluster", path: "~/notes.md" })));
    expect(new Set(r).size).toBe(2);
    writeFileSync(join(home, "scp"), '#!/bin/sh\nfor a; do l="$a"; done\necho half > "$l"\necho \'connection lost\' >&2\nexit 1\n');
    expect(await call("machineFetch", { id: "cluster", path: "~/runs/fields.bin" }).catch((e: any) => e.message)).toContain(
      "connection lost",
    );
    expect(readdirSync(join(home, "Downloads")).sort()).toEqual(["notes 2.md", "notes.md"]);
  });
});
test("processes: a limit in time and size holds, whoever keeps the pipe open", async () => {
  process.env.BATON_DATA ??= data;
  const { run } = await import("../core/util.ts");
  let t = performance.now();
  const a = await run(["/bin/sh", "-c", "echo first; sleep 20 & wait"], { timeout: 300 });
  expect(performance.now() - t).toBeLessThan(4000);
  expect(a).toMatchObject({ code: 124, timedOut: true, out: "first\n" });
  t = performance.now();
  const b = await run(["/bin/sh", "-c", "yes 0123456789 | head -c 200000000"], { max: 1000, timeout: 20_000 });
  expect(b).toMatchObject({ code: 0, cut: true });
  expect(b.out).toHaveLength(1000);
  expect(performance.now() - t).toBeLessThan(2000);
  expect(await run(["/bin/echo", "ok"])).toMatchObject({ code: 0, out: "ok\n", cut: false });
  expect(existsSync(join(home, "Downloads"))).toBe(true);
}, 15000);
