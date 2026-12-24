// The connection logic of the interface with a scripted socket and a clock that runs 50 times faster.
import { beforeEach, expect, test } from "bun:test";

const FAST = 50,
  G = globalThis as any,
  st = globalThis.setTimeout,
  si = globalThis.setInterval,
  t0 = Date.now(),
  realNow = Date.now;
let asleep = 0; // extra time that passed while the phone slept and no timer ran
Date.now = () => t0 + (realNow() - t0) * FAST + asleep;
G.setTimeout = (f: any, ms = 0, ...a: any[]) => st(f, ms / FAST, ...a);
G.setInterval = (f: any, ms = 0, ...a: any[]) => si(f, ms / FAST, ...a);
const secs = (s: number) => new Promise((r) => st(r, (s * 1000) / FAST));
G.window = G;
G.addEventListener = G.removeEventListener = () => {};
G.document = {
  documentElement: { classList: { contains: () => true } },
  visibilityState: "visible",
  hasFocus: () => true,
  addEventListener() {},
};
G.location = { protocol: "https:", host: "mac.example", search: "" };
G.history = { pushState() {}, back() {} };
G.requestAnimationFrame = (f: any) => st(f, 1);
G.cancelAnimationFrame = () => {};

let mode: "ok" | "down" | "no-boot" = "ok",
  run = "run1",
  dead = false; // the other side is gone and nobody notices
const conns: Sock[] = [],
  keys = new Set<string>(),
  did: string[] = [];
class Sock {
  static OPEN = 1;
  readyState = 0;
  onopen: any;
  onmessage: any;
  onclose: any;
  got: any[] = [];
  constructor() {
    conns.push(this);
    const lost = dead;
    st(() => {
      if (mode === "down") return this.drop(1006);
      if (this.readyState || lost) return;
      this.readyState = 1;
      this.onopen?.();
    }, 1);
  }
  drop(code: number) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  close() {
    if (this.readyState > 1) return;
    this.readyState = 2;
    st(() => this.drop(1005), 1);
  }
  reply(o: any) {
    st(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(o) }), 0);
  }
  send(s: string) {
    if (this.readyState === 0) throw new Error("still connecting");
    if (this.readyState > 1) return;
    const m = JSON.parse(s);
    this.got.push(m);
    if (dead) return;
    if (m.m === "hello") return this.reply({ id: m.id, r: { version: "2", run } });
    if (m.m === "boot") {
      if (mode === "no-boot") return this.reply({ id: m.id, e: "Too many requests. Wait a moment." });
      const b = { sessions: [], accounts: [], caps: {}, quotas: [], links: [], ensembles: [], triggers: [], systems: [], machines: [] };
      return this.reply({
        id: m.id,
        r: { ...b, watches: [], prefs: { reserve: {}, defaults: {} }, indexing: false, home: "/", version: "2" },
      });
    }
    if (m.m === "send" || m.m === "interrupt") {
      if (m.key && keys.has(m.key)) return this.reply({ id: m.id, r: null });
      keys.add(m.key);
      did.push(m.p.text || m.m);
    }
    this.reply({ id: m.id, r: null });
  }
}
G.WebSocket = Sock;
const S = await import("../ui/store.ts");
const watch = (p: Promise<any>) => {
  const o = { state: "pending" };
  p.then(
    () => (o.state = "done"),
    (e) => (o.state = e.message),
  );
  return o;
};
beforeEach(async () => {
  mode = "ok";
  dead = false;
  S.connect();
  await secs(3);
  expect(S.online.value).toBe(true);
  did.length = 0;
});

test("a short break: the message arrives once", async () => {
  dead = true;
  const a = watch(S.rpc("send", { uid: "u", text: "one" }));
  await secs(1);
  dead = false;
  conns.at(-1)!.drop(1006);
  await secs(4);
  expect(a.state).toBe("done");
  expect(did).toEqual(["one"]);
});
test("the answer was lost: sent again with the same key, done once", async () => {
  const c = conns.at(-1)!,
    reply = c.reply;
  c.reply = () => {};
  const a = watch(S.rpc("send", { uid: "u", text: "two" }));
  await secs(0.5);
  c.reply = reply;
  c.drop(1006);
  await secs(4);
  expect(a.state).toBe("done");
  expect(did).toEqual(["two"]);
});
test("a long break: everything is given up in time and nothing is sent later", async () => {
  mode = "down";
  conns.at(-1)!.drop(1006);
  const a = watch(S.rpc("send", { uid: "u", text: "early" }));
  await secs(300);
  expect(a.state).toBe("No connection. Check whether this arrived.");
  const b = watch(S.rpc("send", { uid: "u", text: "late" })),
    c = watch(S.rpc("search", { q: "x" }));
  await secs(100);
  expect([b.state, c.state]).toEqual(["No connection. Check whether this arrived.", "No connection to Baton"]);
  mode = "ok";
  await secs(10);
  expect(S.online.value).toBe(true);
  expect(did).toEqual([]);
}, 15000);
test("hours of sleep: an old message or Stop is not carried out on waking", async () => {
  dead = true;
  const a = watch(S.rpc("send", { uid: "u", text: "old" })),
    b = watch(S.rpc("interrupt", { uid: "u" }));
  await secs(0.2);
  dead = false;
  asleep += 3 * 3600_000;
  const c = conns.at(-1)!;
  c.send = () => {}; // this connection is dead for good
  await S.wake();
  await secs(4);
  expect(S.online.value).toBe(true);
  expect([a.state, b.state]).toEqual(Array(2).fill("No connection. Check whether this arrived."));
  expect(did).toEqual([]);
});
test("waking in the middle of connecting, or twice at once, ends with one live connection", async () => {
  dead = true;
  conns.at(-1)!.drop(1006);
  await secs(2); // a new socket that will never open
  dead = false;
  await Promise.all([S.wake(), S.wake()]);
  await secs(5);
  expect(S.online.value).toBe(true);
  expect(conns.filter((c) => c.readyState === 1)).toHaveLength(1);
  S.toasts.value = [];
  for (const c of conns) c.reply({ t: "notify", kind: "needs", title: "T", body: "one question", uid: "u" });
  await secs(1);
  expect(S.toasts.value).toHaveLength(1);
});
test("half a start is no start: it tries again until everything is there", async () => {
  mode = "no-boot";
  conns.at(-1)!.drop(1006);
  await secs(8);
  expect(S.online.value).toBe(false);
  mode = "ok";
  await secs(12);
  expect(S.online.value).toBe(true);
  expect(conns.at(-1)!.got.filter((m) => m.m === "boot")).toHaveLength(1);
});
test("the core was started again: what was in flight is reported, not repeated", async () => {
  dead = true;
  const a = watch(S.rpc("send", { uid: "u", text: "x" }));
  await secs(0.3);
  dead = false;
  run = "run2";
  conns.at(-1)!.drop(1006);
  await secs(4);
  expect(a.state).toBe("Baton was restarted. Check whether this arrived.");
  expect(did).toEqual([]);
});
