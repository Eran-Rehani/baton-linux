// The real interface in WebKit, driven by scripts. Needs dist/Baton.app (scripts/build.sh); without it these tests are skipped.
import { test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { TOKEN, home, portOf } from "./harness.ts";

const app = join(import.meta.dir, "../dist/Baton.app/Contents/MacOS/Baton");
export const it = existsSync(app) ? test : test.skip;
/** Small helpers available to every script below: find, wait, type, press. */
const LIB = `
const W = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (q, r = document) => r.querySelector(q);
const $$ = (q, r = document) => [...r.querySelectorAll(q)];
const U = async (f, m = 7000) => { const t = Date.now(); for (;;) { let v; try { v = f(); } catch {} if (v) return v; if (Date.now() - t > m) throw new Error("timeout " + f); await W(20); } };
const V = (e, v) => { const p = e.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, "value").set.call(e, v); e.setSelectionRange(v.length, v.length); e.dispatchEvent(new Event("input", { bubbles: true })); };
const K = (e, key, o = {}) => e.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...o }));
const B = (t, r = document) => $$("button", r).find((b) => b.textContent.trim().startsWith(t));
const txt = (q) => $(q)?.textContent || "";
const R = {};
`;
export async function ui(js: string): Promise<any> {
  const shot = join(home, `ui-${crypto.randomUUID().slice(0, 6)}.png`);
  const p = Bun.spawn(
    [
      app,
      "--snapshot",
      `http://127.0.0.1:${portOf()}/?t=${TOKEN}`,
      shot,
      "1280x860",
      "light",
      LIB + js + "\nreturn JSON.stringify(R);",
      "0.05",
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  const out = await new Response(p.stdout).text();
  const line = out.split("\n").find((x) => x.startsWith("{"));
  if (!line) throw new Error("UI: " + out.slice(0, 500));
  return JSON.parse(line);
}
