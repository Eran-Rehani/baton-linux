// The door for the phone: who gets in, what a phone may do, what it sees, and that it can be shut again. Tailscale is played by a script.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeTailscale } from "./phone-proxy.ts";
import { S, call, data, down, extra, h, has, home, idle, items, start, th, until, up } from "./harness.ts";

const NAME = "mac.tail0.ts.net",
  OWNER = "owner@example.org",
  PORT = 47700 + Math.floor(Math.random() * 200),
  URL_ = `http://127.0.0.1:${PORT}`,
  net = join(home, "net.json"),
  calls = join(home, "tailscale.log"),
  pushed = join(home, "pushed.jsonl");
const setNet = (x: any) => writeFileSync(net, JSON.stringify({ ...JSON.parse(existsSync(net) ? readFileSync(net, "utf8") : "{}"), ...x }));

beforeAll(async () => {
  const ts = join(home, "tailscale");
  writeFileSync(ts, fakeTailscale(process.execPath, NAME, OWNER, net, calls), { mode: 0o755 });
  setNet({ state: "Running", https: false });
  Object.assign(extra, {
    BATON_TAILSCALE: ts,
    BATON_GATE_PORT: String(PORT),
    BATON_PUSH_SINK: pushed,
    BATON_AWAY_WAIT: "150",
    BATON_AWAY: "1",
  });
  await up();
}, 15000);
afterAll(down);

const from = (x: Record<string, string> = {}) => ({ host: NAME, "tailscale-user-login": OWNER, ...x });
const get = (path: string, x: Record<string, string> = {}, o: RequestInit = {}) => fetch(URL_ + path, { ...o, headers: from(x) });
const post = (path: string, body: any, x: Record<string, string> = {}) =>
  get(path, { "content-type": "application/json", origin: `https://${NAME}`, ...x }, { method: "POST", body: JSON.stringify(body) });
/** A phone with a live connection. */
async function phone(cookie: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: from({ cookie, origin: `https://${NAME}` }) } as any),
    waits = new Map<number, any>(),
    got: any[] = [];
  let n = 0,
    closed = 0;
  ws.onmessage = (e) => {
    const d = JSON.parse(String(e.data));
    if (d.t) return void got.push(d);
    const w = waits.get(d.id);
    d.e ? w.no(Object.assign(new Error(d.e), { v: d.v })) : w.ok(d.r);
  };
  ws.onclose = (e) => (closed = e.code || 1006);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = no;
  });
  const ask = (m: string, p: any = {}, key?: string) =>
    new Promise<any>((ok, no) => {
      waits.set(++n, { ok, no });
      ws.send(JSON.stringify({ id: n, m, p, key }));
    });
  return { ws, got, ask, closed: () => closed };
}
async function pair(scope: "view" | "act") {
  const { code } = await call("pairStart", { scope });
  const r = await post("/pair", { code: `${code.slice(0, 4)} ${code.slice(4)}`, name: "Test phone" });
  expect(r.status).toBe(200);
  const c = r.headers.get("set-cookie")!;
  return { cookie: c.split(";")[0], header: c };
}
const refused = (p: Promise<any>) =>
  p.then(
    () => "allowed",
    (e: any) => e.message,
  );
let act: { cookie: string; header: string }, p: Awaited<ReturnType<typeof phone>>;

test("closed until the owner opens it, and only with a certificate", async () => {
  expect(await refused(get("/"))).not.toBe("allowed");
  let s = await call("phonesOn", { on: true });
  expect(s).toMatchObject({ on: true, ready: false, why: "HTTPS certificates are off in Tailscale" });
  expect(await refused(get("/"))).not.toBe("allowed");
  expect(existsSync(calls)).toBe(false);
  setNet({ https: true });
  s = await call("phones");
  expect(s).toMatchObject({ ready: true, url: `https://${NAME}`, tailscale: { phones: [{ name: "phone" }] } });
  expect(readFileSync(calls, "utf8")).toBe(`serve --bg --https=443 http://127.0.0.1:${PORT}\n`);
  expect(JSON.stringify(s)).not.toContain(OWNER);
});
test("nobody else gets in: other address, other person, other page, the internet", async () => {
  expect((await fetch(URL_ + "/", { headers: { "tailscale-user-login": OWNER } })).status).toBe(421);
  expect((await get("/", { "tailscale-user-login": "guest@example.org" })).status).toBe(403);
  expect((await fetch(URL_ + "/", { headers: { host: NAME } })).status).toBe(403);
  expect((await get("/me", { origin: "https://evil.example" })).status).toBe(403);
  expect((await get("/me", { "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await get("/", { "tailscale-funnel-request": "?1" })).status).toBe(403);
});
test("unpaired: the empty page and nothing more", async () => {
  const r = await get("/");
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(r.headers.get("set-cookie")).toBeNull();
  expect(await r.text()).toContain('class="phone"');
  expect(await (await get("/me")).json()).toEqual({});
  for (const path of ["/ws", "/file?path=/etc/hosts", "/blob/x", "/index.html", "/app.html"]) expect((await get(path)).status).toBe(401);
  for (const path of ["/upload", "/push", "/leave"]) expect((await post(path, {})).status).toBe(401);
  for (const path of ["/../core/main.ts", "/%2e%2e/package.json", "/fonts/../../package.json"]) expect((await get(path)).status).toBe(404);
  // the Mac's own token opens nothing here
  const token = JSON.parse(readFileSync(join(data, "core.json"), "utf8")).token;
  expect((await get("/ws", { "x-baton-token": token, cookie: `baton=${token}` })).status).toBe(401);
  expect((await get(`/ws?t=${token}`)).status).toBe(401);
});
test("pairing: a code from the Mac, few tries, used once", async () => {
  expect((await post("/pair", { code: "12345678" })).status).toBe(403); // nothing is offered
  const { code } = await call("pairStart", { scope: "act" });
  expect(code).toMatch(/^\d{8}$/);
  const wrong = code === "00000000" ? "11111111" : "00000000";
  for (let i = 0; i < 5; i++) expect((await post("/pair", { code: wrong })).status).toBe(403);
  expect((await post("/pair", { code })).status).toBe(403); // five mistakes ended it
  const { code: c2 } = await call("pairStart", { scope: "act" });
  expect((await get("/pair", {}, { method: "POST", body: JSON.stringify({ code: c2 }) })).status).toBe(403); // a plain form cannot send it
  act = await pair("act");
  expect(act.header).toMatch(/^__Host-baton=[a-z2-7]{12}\.[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
  expect(await (await get("/me", { cookie: act.cookie })).json()).toMatchObject({ name: "Test phone", scope: "act", push: false });
  expect((await get("/ws", { cookie: act.cookie.slice(0, -2) + "xx" })).status).toBe(401);
  p = await phone(act.cookie);
});
test("what a phone sees: no settings secrets, no paths of programs, no process numbers", async () => {
  await call("prefs", { policyOk: { "trust:/secret/place": true } });
  const b = await p.ask("boot"),
    s = JSON.stringify(b);
  expect(b.sessions.length).toBeGreaterThan(3);
  expect(b.sessions.some((x: any) => x.uid === "claude-work:" + h.main)).toBe(true);
  for (const x of ["/secret/place", "fake-claude", ".claude-secondary", '"pid"', ".jsonl", '"action"', "accountFile"])
    expect(s).not.toContain(x);
  expect(b.prefs.policyOk).toEqual({});
  const o = await p.ask("open", { uid: "claude-work:" + h.main });
  expect(o.items.length).toBeGreaterThan(5);
  expect(o.session.path).toBeUndefined();
});
test("what a phone cannot do", async () => {
  const u = "claude-work:" + h.main;
  for (const m of "terminal tty term termIn termSize termEnd prefs account ui quit quotabar reveal openPath exportMd check verdict status phones phonesOn pairStart phoneSet phoneRemove constructor __proto__ toString".split(
    " ",
  ))
    expect(await refused(p.ask(m, { uid: u, id: "compute", path: "/etc" }))).toBe("This works on the Mac only");
  const st = (x: any) => refused(p.ask("start", { account: "claude-1", cwd: th, prompt: "x", ...x }));
  expect(await st({ cwd: join(home, "elsewhere") })).toContain("on the Mac first");
  expect(await st({ access: "full" })).toContain("on the Mac");
  expect(await st({ access: "auto" })).toContain("on the Mac");
  expect(await st({ account: "opencode", model: "paid/best" })).toContain("bills per token");
  expect(await st({ account: "openai-plus" })).toContain("not available");
  expect(await st({ prompt: { a: 1 } })).toContain("Missing");
  expect(await st({ prompt: "x".repeat(70_000) })).toContain("Too long");
  expect(await st({ images: [{ path: "/etc/hosts", mime: "image/png" }] })).toContain("no longer available");
  expect(await st({ account: "claude-work", cwd: join(h.wb, "personal-site") })).toContain("may not be used");
  expect(await refused(p.ask("configure", { uid: u, set: { access: "full" } }))).toContain("on the Mac");
  expect(await refused(p.ask("changes", { uid: "nope", cwd: "/etc" }))).toContain("no longer exists");
  expect(await refused(p.ask("files", { cwd: "/etc", q: "" }))).toContain("on the Mac first");
  expect(
    await refused(p.ask("trigger", { when: { type: "time", at: Date.now() + 1e6 }, do: { type: "start", uid: u, spec: {} } })),
  ).toContain("Only messages");
});
test("a question about trust or money goes to the Mac, whatever the phone claims", async () => {
  await call("account", { id: "claude-work", set: { enabled: true } });
  const s = [...S.values()].find((x) => x.account === "claude-1" && x.cwd.includes("ai-quota-bar"))!;
  const r = await refused(
    p.ask("start", { account: "claude-work", cwd: s.cwd, prompt: "x", confirm: [`folder:claude-work|${s.cwd}`, `trust:${s.cwd}`] }),
  );
  expect(r).toContain("Answer this on the Mac");
  expect((await call("boot")).prefs.policyOk[`claude-work|${s.cwd}`]).toBeUndefined();
});
test("a phone starts, answers and follows; a call sent twice is done once", async () => {
  const u = await p.ask("start", { account: "claude-1", cwd: th, prompt: "run it please", addDirs: ["/"], access: "ask" }, "k1");
  expect(await p.ask("start", { account: "claude-1", cwd: th, prompt: "run it please" }, "k1")).toBe(u);
  await until(() => p.got.some((e) => e.t === "sessions" && e.list.some((s: any) => s.uid === u && s.pending.length)));
  const seen = p.got
    .findLast((e) => e.t === "sessions" && e.list.some((s: any) => s.uid === u && s.pending.length))
    .list.find((s: any) => s.uid === u);
  expect(seen.pending[0].choices.map((c: any) => c.label)).toEqual(["Allow", "Deny"]); // no lasting rule, no higher mode
  const real = S.get(u).pending[0];
  expect(real.choices).toHaveLength(4);
  expect(await refused(p.ask("answer", { uid: u, id: real.id, answer: { choice: real.choices[1].id } }))).toBe("Choose this on the Mac");
  expect(p.got.some((e) => e.t === "items" && e.uid === u)).toBe(false); // not opened yet
  await p.ask("open", { uid: u });
  await p.ask("answer", { uid: u, id: real.id, answer: { choice: "allow" } });
  await until(() => p.got.some((e) => e.t === "items" && e.uid === u && e.items.some((i: any) => i.text?.startsWith("Done"))));
  await idle(u);
  const twice = await Promise.all([p.ask("send", { uid: u, text: "once" }, "k2"), p.ask("send", { uid: u, text: "once" }, "k2")]);
  expect(twice[0]).toEqual(twice[1]);
  await has(u, "You said once");
  expect((await items(u)).filter((i) => i.k === "user" && i.text === "once")).toHaveLength(1);
  expect((await call("phones")).activity.map((a: any) => a.action)).toEqual(expect.arrayContaining(["paired", "start", "answer", "send"]));
});
test("the phone rings when nobody is at the Mac, without the message unless allowed", async () => {
  const sub = { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "BK", auth: "a" } };
  expect((await post("/push", { sub: { ...sub, endpoint: "https://evil.example/x" } }, { cookie: act.cookie })).status).toBe(400);
  expect((await post("/push", { sub: { ...sub, endpoint: "http://127.0.0.1/x" } }, { cookie: act.cookie })).status).toBe(400);
  expect((await post("/push", { sub }, { cookie: act.cookie })).status).toBe(200);
  const rang = () =>
    existsSync(pushed)
      ? readFileSync(pushed, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  await p.ask("presence", { uid: null, focused: false });
  const u = await start("claude-2", "question for me");
  await until(() => rang().length === 1);
  expect(rang()[0]).toMatchObject({ kind: "needs", uid: u, title: "Claude 2 needs you", body: "" });
  await until(() => S.get(u)?.pending.length);
  await call("answer", { uid: u, id: S.get(u).pending[0].id, answer: { choice: "deny" } });
  await idle(u);
  expect((await post("/push", { details: true }, { cookie: act.cookie })).status).toBe(200);
  // Baton is open on the phone: it shows the notice itself, and rings only if the question stays open
  await p.ask("presence", { uid: null, focused: true });
  const v = await start("claude-2", "question number two");
  await until(() => p.got.some((e) => e.t === "notify" && e.uid === v));
  expect(rang()).toHaveLength(1);
  await p.ask("presence", { uid: null, focused: false });
  await until(() => rang().length === 2);
  expect(rang()[1].body).toContain("question number two");
  await call("answer", { uid: v, id: S.get(v).pending[0].id, answer: { choice: "deny" } });
});
test("look only means look only, and changing the right ends open connections", async () => {
  const v = await pair("view"),
    q = await phone(v.cookie),
    u = "claude-work:" + h.main;
  expect((await q.ask("open", { uid: u })).items.length).toBeGreaterThan(5);
  for (const m of ["send", "start", "answer", "interrupt", "configure", "takeover", "trigger", "archive"])
    expect(await refused(q.ask(m, { uid: u, text: "x" }))).toBe("This phone may only look");
  expect(
    (await get("/upload", { cookie: v.cookie, "content-type": "image/png", origin: `https://${NAME}` }, { method: "POST", body: "x" }))
      .status,
  ).toBe(403);
  const d = (await call("phones")).devices.at(-1);
  expect(d).toMatchObject({ scope: "view", online: true });
  await call("phoneSet", { id: d.id, scope: "act" });
  await until(() => q.closed() === 4000);
  expect(await (await get("/me", { cookie: v.cookie })).json()).toMatchObject({ scope: "act" });
  await call("phoneRemove", { id: d.id });
  expect(await (await get("/me", { cookie: v.cookie })).json()).toEqual({});
});
test("too much is too much", async () => {
  const r = await Promise.all(Array.from({ length: 8 }, () => refused(p.ask("refreshQuota"))));
  expect(r.filter((x) => x.includes("Too many")).length).toBe(5);
});
test("removed and shut: the connection ends and only Baton's own entry is taken back", async () => {
  for (const d of (await call("phones")).devices) await call("phoneRemove", { id: d.id });
  await until(() => p.closed() === 4001);
  expect((await get("/ws", { cookie: act.cookie })).status).toBe(401);
  const s = await call("phonesOn", { on: false });
  expect(s).toMatchObject({ on: false, ready: false, devices: [] });
  expect(readFileSync(calls, "utf8").trim().split("\n").at(-1)).toBe("serve --https=443 off");
  expect(await refused(get("/"))).not.toBe("allowed");
  // somebody else's entry is neither used nor removed
  const lines = readFileSync(calls, "utf8").trim().split("\n").length;
  setNet({ serve: { TCP: { 443: {} }, Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } } });
  expect((await call("phonesOn", { on: true })).why).toContain("Another program");
  await call("phonesOn", { on: false });
  setNet({ serve: { AllowFunnel: { [`${NAME}:443`]: true } } });
  expect((await call("phonesOn", { on: true })).why).toContain("Funnel");
  await call("phonesOn", { on: false });
  expect(readFileSync(calls, "utf8").trim().split("\n").length).toBe(lines);
});
