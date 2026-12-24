// Connecting an account by hand, in the real interface.
import { afterAll, beforeAll, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { startService } from "./fake-service.ts";
import { S, call, down, events, extra, has, home, start, until, up } from "./harness.ts";
import { it, ui } from "./webkit.ts";
const notes = startService({ auth: "key" }),
  mail = startService();
beforeAll(async () => {
  writeFileSync(join(home, "browser"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }); // opens nothing
  Object.assign(extra, { BATON_SECRETS: join(home, "secrets.json"), BATON_OPEN: join(home, "browser") });
  await up();
}, 20000);
afterAll(async () => {
  await down();
  notes.stop();
  mail.stop();
});
const list = () => events.filter((e) => e.t === "connections").at(-1)?.list || [];

it("connect with a key, set the rules, give up a sign-in", async () => {
  const r = await ui(`
    baton.command("connections");
    await U(() => $(".svcs"));
    R.services = $$(".svcs button").length;
    $$(".svcs button").at(-1).click();
    await U(() => $(".sheet .field"));
    const field = (p) => $$(".sheet .field").find((f) => f.placeholder.startsWith(p));
    R.shut = B("Connect", $(".sheet > footer")).disabled;
    V(field("https"), ${JSON.stringify(notes.url)});
    V(field("Name"), "Notes");
    V(field("Key"), "wrong");
    R.hidden = field("Key").type;
    await W(60);
    B("Connect", $(".sheet > footer")).click();
    R.error = (await U(() => $(".sheet .need-t"))).textContent;
    V(field("Key"), ${JSON.stringify(notes.knobs.key)});
    await W(60);
    B("Connect", $(".sheet > footer")).click();
    await U(() => txt(".ttl h1") === "Notes");
    R.closed = !$(".sheet");
    R.toast = txt(".toast");
    await U(() => $(".agts button.on"));
    const chip = (t) => $$(".agts button").find((b) => b.textContent.includes(t));
    R.start = [chip("Claude 1").className, chip("Work").className];
    chip("Work").click();
    R.warning = (await U(() => $(".sheet p"))).textContent;
    B("Cancel", $(".sheet")).click();
    await U(() => !$(".sheet"));
    R.still = chip("Work").className;
    chip("Work").click();
    await U(() => $(".sheet"));
    B("Allow", $(".sheet")).click();
    await U(() => chip("Work").className === "on");
    chip("Claude 1").click();
    await U(() => chip("Claude 1").className === "");
    B("Always ask").click();
    await U(() => B("Always ask").className === "on");
    B("Never").click();
    await U(() => B("Never").className === "on");
    R.light = !!B("Ask if others notice");
    // Rename
    $(".mach .acts .menu button").click();
    B("Rename", await U(() => $(".pop"))).click();
    const n = await U(() => $(".ttl input"));
    V(n, "My notes");
    K(n, "Enter");
    await U(() => txt(".ttl h1") === "My notes");
    // A sign-in page that nobody uses
    baton.command("connections");
    (await U(() => $("[title='Connect an account']"))).click();
    await U(() => $(".sheet .svcs"));
    $$(".sheet .svcs button").at(-1).click();
    await U(() => field("https"));
    V(field("https"), ${JSON.stringify(mail.url)});
    await W(60);
    B("Connect", $(".sheet > footer")).click();
    await U(() => $(".waitb"));
    R.cards = $$(".mc").length;
    B("Cancel", $(".sheet > footer")).click();
    await U(() => !$(".sheet") && $$(".mc").length === 1);
    R.left = $$(".mc").length;
  `);
  expect(r).toMatchObject({
    services: 7,
    shut: true,
    hidden: "password",
    error: "The service does not accept this key",
    closed: true,
    toast: "Notes is connected",
    start: ["on", ""],
    still: "",
    light: false,
    cards: 2,
    left: 1,
  });
  expect(r.warning).toContain("company's account");
  expect(list()).toHaveLength(1);
  expect(list()[0]).toMatchObject({ name: "My notes", read: "ask", change: "never", agents: { "claude-1": false, "claude-work": true } });
}, 40000);
it("a card shows the whole request; the keys say yes only after a moment; removing", async () => {
  const id = list()[0].id;
  await call("connectionSet", { id, set: { read: "free", change: "ask", name: "Notes" } });
  const u = await start("claude-2", "hello");
  await has(u, "You said hello");
  await call("send", {
    uid: u,
    text:
      "mcp use_connection " +
      JSON.stringify({
        connection: "notes",
        tool: "send_message",
        arguments: { to: ["a@example.org"], bcc: ["b@example.org"], subject: "<b>Hi</b>", body: "One\nTwo" },
      }),
  });
  await until(() => S.get(u)?.pending.length);
  const r = await ui(`
    baton.command("open", ${JSON.stringify(u)});
    const c = await U(() => $(".pend .flds"));
    R.head = txt(".pend header b");
    R.rows = $$(".flds dt").map((d, i) => d.textContent + "=" + $$(".flds dd")[i].textContent);
    R.html = $$(".flds b").length;
    K(document.body, "Enter", { metaKey: true });
    await W(100);
    R.early = !!$(".pend");
    await W(600);
    K(document.body, "Enter", { metaKey: true });
    await U(() => !$(".pend"));
    await U(() => /send_message done/.test(txt(".col")));
    // What was allowed for good can be taken back; the connection goes when it is removed.
    baton.command("connection", ${JSON.stringify(id)});
    await U(() => $(".cnl button"));
    R.did = txt(".cnl button > span:not(.badge)");
    $(".mach .acts .menu button").click();
    B("Remove", await U(() => $(".pop"))).click();
    await U(() => $(".sheet"));
    B("Remove", $(".sheet > footer")).click();
    await U(() => $(".svcs"));
    R.gone = true;
  `);
  expect(r).toMatchObject({
    head: "Allow Notes?",
    rows: ["To=a@example.org", "Bcc=b@example.org", "Subject=<b>Hi</b>", "Body=One\nTwo"],
    html: 0,
    early: true,
    did: "Send message<b>Hi</b>",
    gone: true,
  });
  expect(notes.calls.filter((x) => x.tool === "send_message").length).toBe(1);
  expect(list()).toEqual([]);
}, 40000);
