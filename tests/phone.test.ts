// The phone interface itself, in WebKit at iPhone size, through the real gateway with scripted agents. Needs dist/Baton.app.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, down, extra, home, start, up } from "./harness.ts";
import { fakeTailscale, proxy, type Proxied } from "./phone-proxy.ts";

const app = join(import.meta.dir, "../dist/Baton.app/Contents/MacOS/Baton"),
  it = existsSync(app) ? test : test.skip,
  NAME = "mac.tail0.ts.net",
  WHO = "owner@example.org",
  PORT = 47900 + Math.floor(Math.random() * 90);
let px: Proxied;
beforeAll(async () => {
  writeFileSync(join(home, "tailscale"), fakeTailscale(process.execPath, NAME, WHO, join(home, "net.json")), { mode: 0o755 });
  Object.assign(extra, { BATON_TAILSCALE: join(home, "tailscale"), BATON_GATE_PORT: String(PORT), BATON_AWAY: "0" });
  await up();
  await call("phonesOn", { on: true });
  px = proxy(PORT, NAME, WHO);
}, 15000);
afterAll(async () => {
  px?.stop();
  await down();
});
const LIB = `
const W = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (q, r = document) => r.querySelector(q);
const $$ = (q, r = document) => [...r.querySelectorAll(q)];
const U = async (f, m = 7000) => { const t = Date.now(); for (;;) { let v; try { v = f(); } catch {} if (v) return v; if (Date.now() - t > m) throw new Error("timeout " + f); await W(20); } };
const V = (e, v) => { const p = e.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, "value").set.call(e, v); e.dispatchEvent(new Event("input", { bubbles: true })); };
const B = (t, r = document) => $$("button", r).find((b) => b.textContent.trim().startsWith(t));
const txt = (q) => $(q)?.textContent || "";
const R = { errors: [] };
addEventListener("error", (e) => /^ResizeObserver loop/.test(e.message) || R.errors.push(e.message));
addEventListener("unhandledrejection", (e) => R.errors.push(String(e.reason)));
`;
async function ui(js: string): Promise<any> {
  const shot = join(home, `p-${crypto.randomUUID().slice(0, 6)}.png`),
    p = Bun.spawn([app, "--snapshot", px.url + "/", shot, "390x844", "light", LIB + js + "\nreturn JSON.stringify(R);", "0.05"], {
      stdout: "pipe",
      stderr: "ignore",
    });
  const out = await new Response(p.stdout).text(),
    line = out.split("\n").find((x) => x.startsWith("{"));
  if (!line) throw new Error("UI: " + out.slice(0, 500));
  return JSON.parse(line);
}

it("pairs by typing the code, then answers a request and writes a message", async () => {
  const { code } = await call("pairStart", { scope: "act" });
  await start("claude-1", "run it for me");
  const r = await ui(`
    const c = await U(() => $(".code"));
    V(c, "0000 0000");
    R.wrong = (await U(() => txt(".need-t").trim()));
    V($(".code"), "${code}");
    await U(() => $(".tabs"));
    R.head = txt(".ph h1");
    R.badge = txt(".tabs .cnt.need");
    R.buttons = $$(".pend footer button").map((b) => b.textContent);
    B("Allow", $(".pend")).click();
    await U(() => !$(".pend"));
    (await U(() => $$(".ln-m").find((b) => b.textContent.includes("run it for me")))).click();
    await U(() => txt(".say").includes("Done"));
    R.tabs = !!$(".tabs");
    const t = $(".comp textarea");
    V(t, "from the phone");
    t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await W(150);
    R.enter = $$(".say").length; // Return makes a new line on a phone
    $(".go").click();
    await U(() => $$(".say").at(-1).textContent.includes("You said from the phone"));
    history.back();
    await U(() => $(".tabs"));
    R.back = !!$(".askbar");`);
  expect(r).toEqual({
    errors: [],
    wrong: "Wrong code",
    head: expect.stringContaining("1 needs you"),
    badge: "1",
    buttons: ["Allow", "Deny"],
    tabs: false,
    enter: 1,
    back: true,
  });
}, 25000);
it("every page fits the screen and offers nothing that only works on the Mac", async () => {
  const r = await ui(`
    await U(() => $(".tabs"));
    R.pages = [];
    R.wide = [];
    for (const b of $$(".tabs button")) {
      b.click();
      await W(250);
      R.pages.push(txt(".ph h1"));
      if (document.documentElement.scrollWidth > innerWidth || $(".page").scrollWidth > $(".page").clientWidth) R.wide.push(b.textContent);
    }
    $$(".tabs button")[1].click();
    (await U(() => $$(".hit-a").find((b) => b.title.startsWith("Stability")))).click();
    await U(() => $(".turn"));
    $(".acts .btn").click();
    await U(() => $(".pop"));
    R.menu = $$(".pop button").map((b) => b.textContent.trim());
    B("Details", $(".pop")).click();
    await U(() => $(".sheet .ctx"));
    await W(300);
    R.sheet = $(".sheet").getBoundingClientRect().bottom <= innerHeight + 1;
    $(".sheet > header .btn").click();
    await U(() => !$(".sheet"));`);
  expect(r.errors).toEqual([]);
  expect(r.pages).toEqual([expect.any(String), "Sessions", "Relay", "Capacity", "Machines"]);
  expect(r.wide).toEqual([]);
  expect(r.sheet).toBe(true);
  expect(r.menu).toEqual(["Details", "Cross-check", "Hand off", "Rename", "Pin", "Branch into a copy", "Mark as unread", "Archive"]);
}, 25000);
it("removed on the Mac: back to the code at once", async () => {
  const slow = ui(`
    await U(() => $(".tabs"));
    fetch("/push", { method: "POST", headers: { "content-type": "application/json" }, body: '{"details":true}' }); // tells the test it is here
    R.asks = !!(await U(() => $(".code"), 9000));`);
  for (let i = 0; i < 300 && !(await call("phones")).devices[0]?.details; i++) await Bun.sleep(30);
  for (const d of (await call("phones")).devices) await call("phoneRemove", { id: d.id });
  expect(await slow).toEqual({ errors: [], asks: true });
}, 25000);
