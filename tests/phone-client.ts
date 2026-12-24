// A phone for tests: talks to the gateway with the headers Tailscale would add.
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { call, extra, home } from "./harness.ts";
import { fakeTailscale } from "./phone-proxy.ts";

export const NAME = "mac.tail0.ts.net",
  OWNER = "owner@example.org",
  PORT = 47000 + Math.floor(Math.random() * 500),
  net = join(home, "net.json"),
  tailscaleCalls = join(home, "tailscale.log"),
  pushed = join(home, "pushed.jsonl");
export const setNet = (x: any) =>
  writeFileSync(net, JSON.stringify({ ...JSON.parse(existsSync(net) ? readFileSync(net, "utf8") : "{}"), ...x }));
/** Before up(): the core gets a scripted Tailscale and writes notices to a file instead of sending them. */
export function network(more: Record<string, string> = {}) {
  const ts = join(home, "tailscale");
  writeFileSync(ts, fakeTailscale(process.execPath, NAME, OWNER, net, tailscaleCalls), { mode: 0o755 });
  setNet({ state: "Running", https: true });
  Object.assign(extra, { BATON_TAILSCALE: ts, BATON_GATE_PORT: String(PORT), BATON_PUSH_SINK: pushed, ...more });
}
const from = (x: Record<string, string> = {}) => ({ host: NAME, "tailscale-user-login": OWNER, ...x });
export const get = (path: string, x: Record<string, string> = {}, o: RequestInit = {}) =>
  fetch(`http://127.0.0.1:${PORT}${path}`, { ...o, headers: from(x) });
export const post = (path: string, body: any, x: Record<string, string> = {}) =>
  get(path, { "content-type": "application/json", origin: `https://${NAME}`, ...x }, { method: "POST", body: JSON.stringify(body) });
export async function pair(scope: "view" | "act") {
  const { code } = await call("pairStart", { scope }),
    r = await post("/pair", { code, name: "Test phone" });
  expect(r.status).toBe(200);
  return r.headers.get("set-cookie")!.split(";")[0];
}
export async function phone(cookie: string) {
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
  const ask = (m: string, p: any = {}, more: any = {}) =>
    new Promise<any>((ok, no) => {
      waits.set(++n, { ok, no });
      ws.send(JSON.stringify({ id: n, m, p, ...more }));
    });
  return { ws, got, ask, closed: () => closed };
}
/** The refusal, or "allowed: …". */
export const said = (p: Promise<any>): Promise<string> =>
  p.then(
    (r) => "allowed: " + JSON.stringify(r)?.slice(0, 200),
    (e: any) => e.message,
  );
export const rang = () =>
  existsSync(pushed)
    ? readFileSync(pushed, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
