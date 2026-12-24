// Other machines through a scripted SSH: what is read, what stays closed, and that nothing logs in by itself.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SECRET, fakeSsh } from "./fake-ssh.ts";
import { call, data, down, events, extra, home, until, up } from "./harness.ts";

beforeAll(async () => {
  Object.assign(extra, fakeSsh(home));
  await up();
}, 15000);
afterAll(down);
const list = async () => (await call("machines", {})) as any[],
  one = async (id: string) => (await call("boot")).machines.find((m: any) => m.id === id),
  settled = async (id: string, state?: string) => {
    for (let i = 0; i < 200; i++) {
      const m = await one(id);
      if (m.at && !m.busy && (!state || m.state === state)) return m;
      await Bun.sleep(30);
    }
    throw new Error(id + " did not answer");
  },
  why = (p: Promise<any>) =>
    p.then(
      (r) => "allowed: " + JSON.stringify(r),
      (e: any) => e.message,
    ),
  log = () => readFileSync(join(home, "ssh.log"), "utf8").trim().split("\n");

test("nothing is asked before somebody looks", async () => {
  expect((await call("boot")).machines.map((m: any) => [m.id, m.state])).toEqual([
    ["mac", "new"],
    ["cluster", "new"],
    ["windows", "new"],
    ["handheld", "new"],
  ]);
  expect(existsSync(join(home, "ssh.log"))).toBe(false);
});
test("each machine answers in its own way", async () => {
  await list();
  const w = await settled("windows");
  expect(w).toMatchObject({ state: "on", os: "Windows 11 Pro", cpu: { load: 0.31, cores: 16 } }); // reached on the second address
  expect(w.gpus).toEqual([{ name: "RTX 3060", load: 87, used: 9100 * 1048576, total: 12288 * 1048576, temp: 68, watts: 150.5 }]);
  expect(w.jobs.map((j: any) => [j.name, j.state, j.where])).toEqual([
    ["long_run_b", "running", undefined],
    ["old_run", "failed", "Interrupted by a restart"],
    ["long_run_a", "done", undefined],
  ]);
  const m = await settled("cluster");
  expect(m.jobs.map((j: any) => [j.id, j.state, !!j.closed])).toEqual([
    ["101", "running", false],
    ["102", "running", false],
    ["103", "waiting", false],
    ["104", "running", true],
    ["100", "done", true],
    ["99", "failed", false],
    ["98", "done", false],
  ]);
  expect(m.jobs[0]).toMatchObject({ elapsed: 11560, limit: 43200, gpus: "1× A100", where: "gpu-two" });
  expect(m.jobs[2]).toMatchObject({ limit: 86400, where: "Priority" });
  expect(m.parts.map((p: any) => [p.name, p.nodes, p.free, p.mixed])).toEqual([
    ["gpu-two", 6, 1, 3],
    ["gpu-one", 4, 0, 4],
    ["gpu-big", 2, 0, 0],
    ["cpu-all", 20, 0, 20],
  ]);
  const mac = await settled("mac");
  expect(mac).toMatchObject({ state: "on", os: process.platform === "darwin" ? expect.stringContaining("macOS") : expect.any(String) });
  if (process.platform !== "darwin") expect(mac.os.length).toBeGreaterThan(0);
  expect(mac.mem.used).toBeGreaterThan(1e9);
  expect(mac.mem.used).toBeLessThanOrEqual(mac.mem.total);
  expect(mac.cpu.cores).toBeGreaterThan(1);
  expect((await settled("handheld")).state).toBe("off");
  expect((await settled("handheld")).why).toBe("Not reachable");
}, 20000);
test("the cluster is asked rarely, and only through the open connection", async () => {
  const before = log().filter((l) => l.startsWith("cluster|check=0")).length;
  for (let i = 0; i < 5; i++) await list();
  await Bun.sleep(150);
  expect(log().filter((l) => l.startsWith("cluster|check=0")).length).toBe(before);
  expect(
    log()
      .filter((l) => l.startsWith("cluster"))
      .every((l) => l.includes("ControlPath=/tmp/cluster-%r.sock")),
  ).toBe(true);
  // closed connection: nothing but the check goes out, and a login is offered
  rmSync(join(home, "master-open"));
  expect(await why(call("machineFiles", { id: "cluster", path: "~" }))).toBe("Cluster waits for your login");
  expect(log().at(-1)).toContain("check=1");
  writeFileSync(join(home, "master-open"), "");
});
test("files: odd names, languages, links, pictures, binaries", async () => {
  const r = await call("machineFiles", { id: "cluster", path: "~" });
  expect(r.path.endsWith("/remote")).toBe(true);
  expect(r.entries.filter((e: any) => e.dir).map((e: any) => e.name)).toEqual([
    "empty",
    "innocent",
    "it's a $(folder); x",
    "runs",
    "sealed-runs",
  ]);
  expect((await call("machineFiles", { id: "cluster", path: "~/it's a $(folder); x" })).entries).toEqual([]);
  expect((await call("machineFiles", { id: "cluster", path: "~/runs" })).entries.map((e: any) => e.name)).toContain("עברית קובץ.txt");
  expect((await call("machinePreview", { id: "cluster", path: "~/runs/עברית קובץ.txt" })).text).toBe("שלום\n");
  expect((await call("machinePreview", { id: "cluster", path: "~/runs/scan-01/slurm-101.out" })).text).toBe("step 1\nprogress 100%\ndone\n");
  expect(await call("machinePreview", { id: "cluster", path: "~/runs/fields.bin" })).toEqual({ size: 6 });
  expect((await call("machinePreview", { id: "cluster", path: "~/runs/scan-01/plot.png" })).image).toMatch(/^\/blob\//);
  expect(await why(call("machineFiles", { id: "cluster", path: "/no/such'; echo @list; echo 'd|0|0|x" }))).toBe(
    "This folder cannot be opened",
  );
});
test("closed results stay closed, on every way to them", async () => {
  const shut = "Closed until these results are scored",
    said: string[] = [];
  const t = async (m: string, p: any) => {
    const x = await why(call(m, { id: "cluster", ...p }));
    said.push(x);
    return x;
  };
  expect(await t("machineFiles", { path: "~/sealed-runs" })).toBe(shut);
  expect(await t("machineFiles", { path: "~/SEALED-RUNS/out" })).toBe(shut);
  expect(await t("machineFiles", { path: "~/innocent" })).toBe(shut); // a link into it
  expect(await t("machineFiles", { path: "~/innocent/out" })).toBe(shut);
  expect(await t("machinePreview", { path: "~/innocent.txt" })).toBe(shut);
  expect(await t("machinePreview", { path: "~/innocent/out/result.txt" })).toBe(shut);
  expect(await t("machineFetch", { path: "~/innocent.txt" })).toBe(shut);
  expect(await t("machineLog", { job: "104" })).toBe(shut);
  expect(await t("machineLog", { job: "105" })).toBe(shut); // an ordinary job whose output is a link into it
  expect(await t("machineCancel", { job: "104" })).toContain("closed study");
  const d = await call("machineJob", { id: "cluster", job: "104" });
  expect(d.closed).toBe(true);
  expect(existsSync(join(home, "cancelled"))).toBe(false);
  expect(said.join() + JSON.stringify(d) + JSON.stringify(events)).not.toContain(SECRET.slice(0, 8));
  expect((await call("machineFiles", { id: "cluster", path: "~" })).entries.find((e: any) => e.name === "sealed-runs").closed).toBe(true);
});
test("jobs: details, output, cancelling, and only real numbers", async () => {
  const d = await call("machineJob", { id: "cluster", job: "101" });
  expect(d).toMatchObject({ closed: false, log: true });
  expect(Object.fromEntries(d.facts)).toMatchObject({ State: "running", Node: "gpu-two-04", Resources: "cpu=8, mem=64G, gpu=1" });
  expect((await call("machineLog", { id: "cluster", job: "101" })).text).toContain("progress 100%");
  for (const job of ["101; rm -rf ~", "", "1 2", "$(x)", "-1"]) {
    expect(await why(call("machineCancel", { id: "cluster", job }))).toBe("Unknown job");
    expect(await why(call("machineLog", { id: "cluster", job }))).toBe("Unknown job");
  }
  await call("machineCancel", { id: "cluster", job: "101" });
  expect(readFileSync(join(home, "cancelled"), "utf8")).toBe("101\n");
  expect(await why(call("machineCancel", { id: "windows", job: "101" }))).toBe("Only for cluster jobs");
});
test("a watched job tells when it is over", async () => {
  writeFileSync(join(home, "more-jobs"), "200|long one|RUNNING|gpu-two|0:10|1:00:00|1|1G|gpu:a100:1|gpu-two-01|/x\n");
  const look = async () => {
    await Bun.sleep(3100); // the shortest time between two forced questions
    await call("machines", { force: true, id: "cluster" });
    await Bun.sleep(300);
  };
  await look();
  await call("machineWatch", { id: "cluster", job: "200", on: true });
  expect((await call("boot")).watches).toMatchObject([{ machine: "cluster", id: "200", name: "long one" }]);
  rmSync(join(home, "more-jobs"));
  writeFileSync(join(home, "ended"), "200|long one|TIMEOUT|01:00:00|2026-12-23T10:00:00|gpu-two|/x\n");
  await look();
  await until(() => events.some((e) => e.t === "notify" && e.kind === "job"));
  expect(events.find((e) => e.t === "notify" && e.kind === "job")).toMatchObject({
    title: "long one",
    sub: "Cluster",
    body: "failed",
    machine: "cluster",
  });
  expect((await call("boot")).watches).toEqual([]);
}, 20000);
test("copying never replaces a file; a terminal opens on the machine", async () => {
  const a = await call("machineFetch", { id: "cluster", path: "~/notes.md" }).catch((e: any) => e.message);
  expect(a).toBe("~/Downloads/notes.md");
  expect(await call("machineFetch", { id: "cluster", path: "~/notes.md" })).toBe("~/Downloads/notes 2.md");
  expect(readdirSync(join(home, "Downloads")).sort()).toEqual(["notes 2.md", "notes.md"]);
  const id = await call("term", { machine: "windows", shell: "wsl:Ubuntu", cols: 80, rows: 24 }),
    seen = () =>
      events
        .filter((e) => e.t === "term" && e.id === id)
        .map((e) => e.d)
        .join("");
  await until(() => seen().includes("wsl.exe -d Ubuntu"));
  expect(seen()).toContain("welcome to gpu-pc-lan");
  await call("termEnd", { id });
  expect(await why(call("term", { machine: "windows", shell: "wsl:x; calc", cols: 80, rows: 24 }))).toBe("No terminal on this machine");
  expect(await why(call("term", { machine: "mac", cols: 80, rows: 24 }))).toBe("No terminal on this machine");
});
test("adding a machine: checked first, and an address is only an address", async () => {
  const add = (ssh: string, name = "Studio") => why(call("machineAdd", { name, ssh, kind: "linux" }));
  for (const x of ["-oProxyCommand=touch /tmp/x", "a b", "a;b", "", "x`y`"]) expect(await add(x)).toBe("Enter an SSH alias or user@host");
  expect(await add("stranger")).toBe("Unknown host key: connect once in Terminal");
  expect(await add("nowhere")).toBe("Unknown address");
  expect(await add("cluster")).toBe("This machine is already there");
  expect(existsSync(join(data, "machines.json"))).toBe(false);
});
