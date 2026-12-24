// Clicks and types in the real interface, in WebKit, against scripted agents.
import { afterAll, beforeAll, expect } from "bun:test";
import { join } from "node:path";
import { S, down, h, up } from "./harness.ts";
import { it, ui } from "./webkit.ts";

beforeAll(up, 15000);
afterAll(down);
const main = "claude-work:" + h.main;

it.concurrent(
  "start from the sheet, approve with the keyboard, follow up",
  async () => {
    const r = await ui(`
    baton.command("new");
    const t = await U(() => $(".sheet textarea"));
    await U(() => $(".ag.on"));
    $$(".ag").find((b) => b.textContent.includes("Antigravity")).click();
    // the instant the request appears, the keys for "yes" are pressed
    new MutationObserver((_, o) => {
      if (!$(".pend footer")) return;
      o.disconnect();
      K(document.body, "Enter", { metaKey: true });
      R.early = true;
    }).observe(document.body, { childList: true, subtree: true });
    V(t, "please edit with permission");
    await W(80);
    K(t, "Enter");
    await U(() => $(".pend .diff .l.a"));
    R.badge = txt(".nav .cnt.need");
    R.ask = txt(".pend header b");
    await W(250);
    R.guarded = R.early && !!$(".pend"); // too early: ignored
    V($(".comp textarea"), "half a message");
    $(".comp textarea").focus();
    await W(400);
    K($(".comp textarea"), "Enter", { metaKey: true, shiftKey: true }); // typing: must not approve
    await W(150);
    R.typing = !!$(".pend");
    V($(".comp textarea"), "");
    $(".comp textarea").blur();
    await W(60);
    K(document.body, "Enter", { metaKey: true, repeat: true }); // a held key
    baton.command("palette");
    await U(() => $(".pal"));
    K(document.body, "Enter", { metaKey: true }); // behind the search window
    await W(150);
    R.shielded = !!$(".pend");
    baton.command("palette");
    await U(() => !$(".pal"));
    await W(60);
    K(document.body, "Enter", { metaKey: true });
    await U(() => !$(".pend") && txt(".say").includes("Applied"));
    R.title = txt(".ttl h1");
    const c = $(".comp textarea");
    V(c, "hello there");
    await W(40);
    K(c, "Enter");
    await U(() => $$(".say").at(-1).textContent.includes("Echo: hello there"));
    R.context = !!(await U(() => $(".ctx")));
    R.emptied = c.value;`);
    expect(r).toEqual({
      badge: "1",
      early: true,
      guarded: true,
      typing: true,
      shielded: true,
      ask: "Make this edit?",
      title: "please edit with permission",
      context: true,
      emptied: "",
    });
  },
  25000,
);

it.concurrent(
  "file mentions, and search that jumps to the message",
  async () => {
    const r = await ui(`
    baton.command("open", "${main}");
    const c = await U(() => $(".comp textarea"));
    V(c, "look at @AGEN");
    await U(() => $(".hints button"));
    R.file = txt(".hints .on b");
    K(c, "Enter");
    await W(80);
    R.value = c.value;
    V(c, "");
    baton.command("palette");
    const p = await U(() => $(".pal input"));
    V(p, "viscosity");
    const hit = await U(() => $$(".pal-l section").find((s) => s.textContent.startsWith("Conversations")).querySelector("button"));
    R.mark = txt(".pal mark");
    hit.click();
    R.jump = (await U(() => $(".say.hit"))).textContent.includes("viscosity");
    R.math = $$(".katex").length > 4;
    R.rows = $$(".md table tr").length;`);
    expect(r).toEqual({ file: "@AGENTS.md", value: "look at @AGENTS.md ", mark: "viscosity", jump: true, math: true, rows: 3 });
  },
  25000,
);

it.concurrent(
  "terminal, details, every page, no script errors",
  async () => {
    const r = await ui(`
    R.errors = [];
    addEventListener("error", (e) => /^ResizeObserver loop/.test(e.message) || R.errors.push(e.message)); // a browser notice, not a script error
    addEventListener("unhandledrejection", (e) => R.errors.push(String(e.reason)));
    baton.command("open", "${main}");
    await U(() => $(".turn"));
    baton.command("terminal");
    R.terminal = !!(await U(() => $(".xterm-screen")));
    await W(700);
    baton.command("terminal");
    await U(() => !$(".term"));
    $$(".work-h").forEach((b) => b.click());
    await W(60);
    R.steps = $$(".step").length > 6;
    B("Changes").click();
    await U(() => $(".insp .empty"));
    R.pages = [];
    for (const p of ["relay", "capacity", "insights", "systems", "settings"]) { baton.command(p); await W(200); R.pages.push(txt(".ph h1")); }
    baton.command("back");
    await W(80);
    R.back = txt(".ph h1");
    baton.command("capacity");
    await U(() => $$(".cap .meter").length > 6);`);
    expect(r).toEqual({
      errors: [],
      terminal: true,
      steps: true,
      pages: ["Relay", "Capacity", "Insights", "Machines", "Settings"],
      back: "Machines",
    });
  },
  25000,
);

it.concurrent(
  "hand off, schedule, and the refusal shown for a personal folder",
  async () => {
    const r = await ui(`
    baton.command("open", "${main}");
    await U(() => $(".turn"));
    $('.acts [title^="Hand off"]').click();
    R.brief = (await U(() => $(".brief"))).value.includes("## Original request");
    $$(".ag").find((b) => b.textContent.includes("Claude 1")).click();
    await W(80);
    B("Hand off", $(".sheet > footer")).click();
    await U(() => !$(".sheet") && txt(".links").includes("Continues from"));
    baton.command("open", "${main}");
    await U(() => txt(".ttl h1").startsWith("Stability"));
    $('.comp [title="Send later"]').click();
    V(await U(() => $(".sheet textarea")), "later please");
    B("At reset").click();
    await W(80);
    B("Schedule", $(".sheet > footer")).click();
    await U(() => !$(".sheet"));
    baton.command("relay");
    R.scheduled = !!(await U(() => $$(".ln-t b").some((b) => b.textContent === "later please")));
    baton.command("link", "baton://new?dir=${encodeURIComponent(join(h.wb, "personal-site"))}&prompt=Hi");
    await U(() => $(".sheet textarea").value === "Hi");
    await U(() => $(".ag.no"));
    R.refused = txt(".ag.no b");
    R.why = txt(".ag.no small").trim();
    K($(".sheet"), "Escape");
    R.closed = !!(await U(() => !$(".sheet")));`);
    expect(r).toEqual({ brief: true, scheduled: true, refused: "Claude Work", why: "Not for this folder", closed: true });
  },
  25000,
);

it.concurrent(
  "a choice in a sheet survives a ranking that arrives with the click",
  async () => {
    const r = await ui(`
    baton.command("new");
    await U(() => $(".ag.on"));
    $$(".sheet .seg button")[1].click();
    await W(200);
    const pick = (n) => $$(".ag").find((b) => b.textContent.includes(n));
    for (const ms of [6, 14, 26]) { // between the arrival of the ranking and the effect that follows it
      baton.poke();
      await W(ms);
      if (!pick("Antigravity").classList.contains("on")) pick("Antigravity").click();
      await W(160);
      if (!pick("Antigravity").classList.contains("on")) throw new Error("lost at " + ms);
      pick("Antigravity").click();
      await W(20);
    }
    R.kept = true;`);
    expect(r).toEqual({ kept: true });
  },
  25000,
);

it.concurrent(
  "every message says when it was sent, and an earlier day is named",
  async () => {
    const old = [...S.values()].find((s) => s.updated < Date.now() - 3 * 86400_000 && s.turns > 0)!;
    const r = await ui(`
    baton.command("open", ${JSON.stringify(old.uid)});
    await U(() => $(".say"));
    const seen = (e) => !!e && +getComputedStyle(e).opacity === 1 && e.getBoundingClientRect().width > 0;
    R.said = $$(".say").every((x) => /^\\d\\d:\\d\\d$/.test(x.querySelector(".say-t").textContent.trim()) && seen(x.querySelector(".say-t")));
    R.asked = $$(".user").every((x) => /^\\d\\d:\\d\\d$/.test(x.querySelector(".um time").textContent) && seen(x.querySelector(".um")));
    R.day = txt(".say-d");
    R.days = $$(".say-d").length;
    baton.command("open", ${JSON.stringify(main)});
    await U(() => $(".ttl h1") && txt(".ttl h1") !== ${JSON.stringify(old.title)} && $(".say"));
    R.today = new Set($$(".say-d").map((x) => x.textContent)).size === $$(".say-d").length;`);
    expect(r).toMatchObject({ said: true, asked: true, days: 1, today: true });
    // With the year when it is not this one, so that this holds in January as well.
    const d = new Date(old.created),
      year = d.getFullYear() === new Date().getFullYear() ? undefined : ("numeric" as const);
    expect(r.day).toBe(d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year }));
  },
  25000,
);
