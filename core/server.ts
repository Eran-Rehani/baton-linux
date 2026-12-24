// The Mac window's own door: only this Mac, only with the token of this start.
import { existsSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { RUN, VERSION, clients, join_, leave, onlyOnce, rpc, safePath, serveRequest, stay, stop, type Client } from "./api.ts";
import * as hub from "./hub.ts";
import { door, openDoor } from "./connections/door.ts";
import { watched } from "./machines/index.ts";
import * as relay from "./relay.ts";
import { blobs, mayShow } from "./tools.ts";
import { DATA, log, now, rid, run, writeJson } from "./util.ts";

const TOKEN = process.env.BATON_TOKEN || rid(40);
export const UI =
  process.env.BATON_UI ||
  [
    join(process.execPath, "../../Resources/ui"),
    join(process.execPath, "../../share/baton/ui"),
    join(import.meta.dir, "../dist/ui"),
  ].find((p) => existsSync(p)) ||
  "";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};
export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const SAFE = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "cache-control": "no-store" };
export const eq = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Without this Bun answers a fault with a page that shows source code and folders. */
export const PLAIN = {
  development: false,
  error(e: Error) {
    log("http", e);
    return new Response("Something went wrong", { status: 500, headers: SAFE });
  },
};
/** Pictures of a conversation and nothing else on the disk. */
export function picture(u: URL): Response | null {
  if (u.pathname.startsWith("/blob/")) {
    const b = blobs.get(u.pathname.slice(6));
    return b && /^image\/(png|jpeg|gif|webp)$/.test(b.mime)
      ? new Response(Buffer.from(b.data, "base64"), { headers: { ...SAFE, "content-type": b.mime } })
      : new Response("Gone", { status: 404 });
  }
  if (u.pathname !== "/file") return null;
  try {
    const f = safePath(u.searchParams.get("path") || "");
    if (mayShow(f) && /\.(png|jpe?g|gif|webp)$/i.test(f) && statSync(f).size < 30e6) return new Response(Bun.file(f), { headers: SAFE });
  } catch {}
  return new Response("Not found", { status: 404 });
}
export async function upload(req: Request, max: number): Promise<Response> {
  const mime = req.headers.get("content-type") || "";
  if (!/^image\/(png|jpeg|gif|webp)$/.test(mime))
    return Response.json({ error: "Only PNG, JPEG, GIF and WebP images can be attached" }, { status: 415 });
  const b = new Uint8Array(await req.arrayBuffer());
  if (b.length > max) return Response.json({ error: "This image is too large" }, { status: 413 });
  let name = "image";
  try {
    name = decodeURIComponent(req.headers.get("x-name") || name).slice(0, 120);
  } catch {}
  return Response.json(hub.saveUpload(name, mime, b));
}
/** A file of the interface. */
export function asset(path: string, headers: Record<string, string> = {}): Response {
  const p = join(UI, path);
  if (!UI || !/^(\/[\w-][\w.-]*)+$/.test(path) || !statSync(p, { throwIfNoEntry: false })?.isFile())
    return new Response("Not found", { status: 404, headers: SAFE });
  return new Response(Bun.file(p), {
    headers: { ...SAFE, "content-type": TYPES[extname(p)] || "application/octet-stream", "content-security-policy": CSP, ...headers },
  });
}

export function serve() {
  let port = 0,
    lastClient = now();
  // Baton can work on without its window; the Mac app is then not there to show notifications.
  hub.onEvent((e) => {
    if (e.t === "notify" && !e.seen && ![...clients].some((c) => c.kind === "shell") && !process.env.BATON_KEEP)
      run([
        "/usr/bin/osascript",
        "-e",
        "on run a",
        "-e",
        "display notification (item 2 of a) with title (item 1 of a) subtitle (item 3 of a)",
        "-e",
        "end run",
        e.title,
        e.body || "Open Baton to see it",
        e.kind === "needs" ? "needs you" : e.kind === "job" ? e.body : "finished",
      ]);
  });
  hub.onEvent((e) => {
    for (const c of clients) {
      if (c.kind === "phone") continue; // gateway.ts decides what those get
      if (e.t === "notify" && e.seen) continue;
      if ((e.t === "items" || e.t === "drop") && !c.subs.has(e.uid)) continue;
      if (c.kind === "shell" && !["notify", "badge", "prefs"].includes(e.t)) continue;
      c.send(e);
    }
  });
  const srv = Bun.serve<{ c: Client }>({
    hostname: "127.0.0.1",
    port: Number(process.env.BATON_PORT || 0),
    idleTimeout: 120,
    maxRequestBodySize: 40 << 20,
    ...PLAIN,
    async fetch(req, s) {
      const u = new URL(req.url),
        host = req.headers.get("host") || "";
      if (host !== `127.0.0.1:${port}`) return new Response("Wrong host", { status: 421 }); // blocks DNS rebinding
      const origin = req.headers.get("origin");
      if (origin && origin !== `http://127.0.0.1:${port}`) return new Response("Forbidden", { status: 403 });
      if (u.pathname === "/mcp") return origin ? new Response("Forbidden", { status: 403 }) : door(req); // for agents, with their own keys
      const cookie = (req.headers.get("cookie") || "").match(/(?:^|;\s*)baton=([a-z2-7]+)/)?.[1] || "",
        given = u.searchParams.get("t") || req.headers.get("x-baton-token") || cookie;
      if (!eq(given, TOKEN)) return new Response("Open Baton from the app.", { status: 401 });
      if (u.pathname === "/ws")
        return s.upgrade(req, { data: { c: { id: rid(), subs: new Set(), terms: new Set(), kind: "ui", send: () => {} } } })
          ? undefined
          : new Response("WebSocket expected", { status: 400 });
      if (u.pathname === "/upload" && req.method === "POST") return upload(req, 40 << 20);
      if (req.method !== "GET") return new Response("Not found", { status: 404 });
      const pic = picture(u);
      if (pic) return pic;
      const f = u.pathname === "/" ? "/index.html" : u.pathname;
      return asset(f, f === "/index.html" ? { "set-cookie": `baton=${TOKEN}; Path=/; HttpOnly; SameSite=Strict` } : {});
    },
    websocket: {
      maxPayloadLength: 8 << 20,
      idleTimeout: 240,
      sendPings: true,
      open(ws) {
        ws.data.c.send = (m) => {
          try {
            ws.send(JSON.stringify(m));
          } catch {}
        };
        join_(ws.data.c);
        stay(false);
      },
      close(ws) {
        leave(ws.data.c);
        lastClient = now();
      },
      message(ws, raw) {
        const c = ws.data.c;
        return serveRequest(c, String(raw), async (m, p, key) => {
          if (!Object.hasOwn(rpc, m)) throw new Error("Unknown request");
          return key ? onlyOnce("mac", key, async () => rpc[m](p, c)) : rpc[m](p, c);
        });
      },
    },
  });
  port = srv.port!;
  openDoor(port);
  writeJson(join(DATA, "core.json"), { port, token: TOKEN, pid: process.pid, version: VERSION, at: now(), run: RUN });
  // Nothing of Baton keeps running without a reason: no window, no working agent, nothing scheduled, no phone access → exit.
  const grace = Number(process.env.BATON_GRACE) || 45_000;
  setInterval(
    () => {
      if ([...clients].some((c) => c.kind !== "phone") || process.env.BATON_KEEP || keepsFor()) {
        lastClient = now();
        return;
      }
      if (hub.active() || (stay() && (relay.armed().length || watched().length))) {
        lastClient = Math.max(lastClient, now() - grace / 2);
        return;
      }
      if (now() - lastClient > grace) {
        log("nothing left to do");
        stop();
      }
    },
    Math.min(10_000, grace / 3),
  );
  return srv;
}
/** Further reasons to stay, set by the parts that have them. */
let keepsFor = () => false;
export const keepWhile = (f: () => boolean) => {
  keepsFor = f;
};
