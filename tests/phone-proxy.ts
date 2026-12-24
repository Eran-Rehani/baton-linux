// Plays Tailscale Serve for tests: forwards a plain local address to the phone gateway with the headers the network would add.
// A browser stores no "__Host-" cookie for a plain address, so the proxy keeps the phone's cookie.
export interface Proxied {
  url: string;
  cookie: () => string;
  stop: () => void;
}
export function proxy(gate: number, name: string, login: string, cookie = ""): Proxied {
  const add = () => ({ host: name, "tailscale-user-login": login, ...(cookie ? { cookie } : {}) }),
    origin = `https://${name}`;
  const srv = Bun.serve<{ up: WebSocket; q: string[] }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, s) {
      const u = new URL(req.url);
      if (u.pathname === "/ws") {
        const up = new WebSocket(`ws://127.0.0.1:${gate}/ws`, { headers: { ...add(), origin } } as any);
        return s.upgrade(req, { data: { up, q: [] } }) ? undefined : new Response("", { status: 400 });
      }
      const h: Record<string, string> = add();
      for (const k of ["content-type", "x-name"]) if (req.headers.get(k)) h[k] = req.headers.get(k)!;
      if (req.method === "POST") h.origin = origin;
      const r = await fetch(`http://127.0.0.1:${gate}${u.pathname}${u.search}`, {
          method: req.method,
          headers: h,
          body: req.method === "POST" ? await req.arrayBuffer() : undefined,
        }),
        set = r.headers.get("set-cookie");
      if (set) cookie = /Max-Age=0/.test(set) ? "" : set.split(";")[0];
      const out = new Headers({ "content-type": r.headers.get("content-type") || "text/plain" });
      const csp = r.headers.get("content-security-policy");
      if (csp) out.set("content-security-policy", csp.replace(/wss:\/\/\S+?(?=[; ])/, "ws://127.0.0.1:*"));
      return new Response(await r.arrayBuffer(), { status: r.status, headers: out });
    },
    websocket: {
      open(ws) {
        const { up, q } = ws.data;
        up.onopen = () => q.splice(0).forEach((m) => up.send(m));
        up.onmessage = (e) => ws.send(String(e.data));
        up.onclose = (e) => ws.close(e.code >= 3000 ? e.code : 1000);
        up.onerror = () => ws.close(1011);
      },
      message(ws, m) {
        ws.data.up.readyState === 1 ? ws.data.up.send(String(m)) : ws.data.q.push(String(m));
      },
      close(ws) {
        ws.data.up.close();
      },
    },
  });
  return { url: `http://127.0.0.1:${srv.port}`, cookie: () => cookie, stop: () => srv.stop(true) };
}
/** A scripted `tailscale` that answers like a network with one Mac and one iPhone. */
export const fakeTailscale = (bun: string, name: string, login: string, state: string, log = "/dev/null") => `#!${bun}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const file = ${JSON.stringify(state)}, a = process.argv.slice(2);
let n = { state: "Running", https: true };
try { n = JSON.parse(readFileSync(file, "utf8")); } catch {}
if (n.delay) await Bun.sleep(n.delay);
if (a[0] === "status") console.log(JSON.stringify({ BackendState: n.state, CertDomains: n.https ? ["${name}"] : null, Self: { DNSName: "${name}.", UserID: 7 }, User: { 7: { LoginName: "${login}" } }, Peer: { x: { OS: "iOS", HostName: "phone", Online: true } } }));
else if (a[1] === "status") console.log(JSON.stringify(n.serve || {}));
else {
  appendFileSync(${JSON.stringify(log)}, a.join(" ") + "\\n");
  if (a.includes("off")) delete n.serve;
  else n.serve = { TCP: { 443: { HTTPS: true } }, Web: { "${name}:443": { Handlers: { "/": { Proxy: a.at(-1) } } } } };
  writeFileSync(file, JSON.stringify(n));
}
`;
