// Connected accounts and a paired phone: it may answer a card, and that is all.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { startService } from "./fake-service.ts";
import { S, call, down, events, extra, has, home, start, until, up } from "./harness.ts";
import { get, network, pair, phone, post, rang, said } from "./phone-client.ts";
const mail = startService({ auth: "key" });
let p: Awaited<ReturnType<typeof phone>>, look: Awaited<ReturnType<typeof phone>>, u: string;
beforeAll(async () => {
  network({ BATON_AWAY: "0", BATON_AWAY_WAIT: "250", BATON_SECRETS: join(home, "secrets.json") });
  await up();
  await call("connectionAdd", { service: "other", name: "Mail", url: mail.url, token: mail.knobs.key });
  await call("phonesOn", { on: true });
  const cookie = await pair("act");
  p = await phone(cookie);
  await post("/push", { sub: { endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "BK", auth: "a" } } }, { cookie });
  await p.ask("presence", { uid: null, focused: false });
  look = await phone(await pair("view"));
  u = await start("claude-2", "hello");
  await has(u, "You said hello");
}, 20000);
afterAll(async () => {
  await down();
  mail.stop();
});
const card = (): Promise<any> => until(() => S.get(u)?.pending[0]),
  use = (tool: string, args: any) =>
    call("send", { uid: u, text: "mcp use_connection " + JSON.stringify({ connection: "mail", tool, arguments: args }) });

test("a phone sees nothing of the connections and can change none", async () => {
  const c = events.filter((e) => e.t === "connections").at(-1).list[0];
  expect(JSON.stringify(await p.ask("boot"))).not.toContain(mail.url);
  expect((await p.ask("boot")).connections).toBeUndefined();
  for (const [m, x] of [
    ["connectionAdd", { service: "other", url: mail.url }],
    ["connectionSet", { id: c.id, set: { read: "free" } }],
    ["connectionLogin", { id: c.id }],
    ["connectionInfo", { id: c.id }],
    ["connectionCancel", { id: c.id }],
    ["connectionRemove", { id: c.id }],
    ["projectAdd", { id: c.id, link: "x" }],
    ["projectRemove", { id: c.id }],
  ] as const)
    expect(await said(p.ask(m, x))).toContain("on the Mac only");
  await call("connectionSet", { id: c.id, set: { on: true } });
  expect(JSON.stringify(p.got)).not.toContain('"connections"');
  // Agents' door is not at the phones' address.
  expect((await get("/mcp")).status).not.toBe(200);
  expect(
    (await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer " + "a".repeat(40) })).status,
  ).toBeGreaterThan(400);
});
test("a yes from a phone is for this once, also for looking", async () => {
  await use("search_mail", { query: "one" });
  const p1 = await card(),
    n = mail.calls.length;
  expect(p1.choices.map((c: any) => c.id)).toEqual(["ok", "one", "deny"]);
  expect(await said(p.ask("answer", { uid: u, id: p1.id, answer: { choice: "ok" } }))).toContain("Choose this on the Mac");
  expect(await said(p.ask("answer", { uid: u, id: p1.id, answer: { choice: "one" } }))).toContain("allowed");
  await until(() => mail.calls.length === n + 1 && S.get(u)?.status === "idle");
  expect(S.get(u)?.grants).toBeUndefined();
  await use("search_mail", { query: "two" });
  const p2: any = await until(() => S.get(u)?.pending[0]?.id !== p1.id && S.get(u)?.pending[0]);
  await call("answer", { uid: u, id: p2.id, answer: { choice: "deny" } });
  await until(() => S.get(u)?.status === "idle");
  mail.calls.length = 0;
});
test("it is told, sees everything, and can say yes or no, but not for good", async () => {
  await use("update_values", { spreadsheetId: "S", range: "A1", values: [["x".repeat(9000)]] });
  const mine = await card(),
    theirs = await until(
      () =>
        p.got
          .filter((e) => e.t === "sessions")
          .flatMap((e) => e.list)
          .filter((s) => s.uid === u && s.pending.length)
          .at(-1)?.pending[0],
    );
  expect(theirs.fields).toEqual(mine.fields); // not shortened
  expect(mine.choices.map((c: any) => c.id)).toEqual(["ok", "always", "deny"]);
  expect(theirs.choices.map((c: any) => c.id)).toEqual(["ok", "deny"]);
  // The locked screen says that something is waited for, not what.
  await until(() => rang().some((r) => r.uid === u && r.kind === "needs" && r.body === ""));
  const say = (x: typeof p, choice: string) => said(x.ask("answer", { uid: u, id: mine.id, answer: { choice } }));
  expect(await say(look, "ok")).toContain("may only look");
  expect(await say(p, "always")).toContain("Choose this on the Mac");
  expect(await say(p, "v0")).toContain("Choose this on the Mac");
  expect(mail.calls.length).toBe(0);
  expect(await say(p, "ok")).toContain("allowed");
  await until(() => mail.calls.length === 1);
  await use("update_values", { spreadsheetId: "S", range: "A2" });
  const next = await until(() => S.get(u)?.pending[0]?.id !== mine.id && S.get(u)?.pending[0]);
  expect(await said(p.ask("answer", { uid: u, id: (next as any).id, answer: { choice: "deny", text: "not now" } }))).toContain("allowed");
  await until(() => S.get(u)?.status === "idle");
  expect(mail.calls.length).toBe(1);
});
