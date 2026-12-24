// Connecting an account: what the owner does once, on the Mac. The rest of Baton only sees what is connected, never how.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { account } from "../config.ts";
import * as hub from "../hub.ts";
import { openUrl } from "../platform.ts";
import { DATA, log, now, oneLine, rid, run } from "../util.ts";
import { service, type Changing, type Connection, type Reading, type Service } from "./catalog.ts";
import { Failed } from "./client.ts";
import { Http, address, hangUp, request } from "./http.ts";
import { begin, connection, drop, history, load, partsOf, reset, save, tell, tidyFiles, toolsOf, trial } from "./index.ts";
import { META, MODERN, type Tool } from "./mcp.ts";
import { discover, ownClient, register, revoke, signIn, whoIs, type Going, type Grant } from "./oauth.ts";
import { BASE, clone, projectId, reachable, wipe } from "./overleaf.ts";
import { forget, keep, secret, veil } from "./secrets.ts";
import { looks, plainName, titleOf } from "./shape.ts";

/** What the owner chose and typed in the sheet. Keys in it go straight to the Keychain. */
export interface Wish {
  service: string;
  name?: string;
  parts?: string[];
  change?: Changing;
  token?: string;
  clientId?: string;
  clientSecret?: string;
  url?: string;
  project?: string;
}
const READING: Reading[] = ["free", "once", "ask"],
  CHANGING: Changing[] = ["never", "ask", "light"],
  going = new Map<string, Going>();
const need = (id: unknown): Connection => connection(String(id)) ?? fail("This connection no longer exists");
const fail = (why: string): never => {
  throw new Http(why);
};
const openPage = async (url: string) => {
  const r = await openUrl(url, run);
  if (r.code) fail("The browser could not be opened");
};
const tidyKey = (s?: string) => (s || "").trim().replace(/^["']|["']$/g, "");

export async function add(w: Wish): Promise<{ id: string }> {
  const s = service(String(w.service)) ?? fail("Unknown service"),
    url = s.sign === "any" ? address(String(w.url || "")) : undefined;
  const parts = s.parts.map((p) => p.id).filter((p) => s.parts.length === 1 || !w.parts || w.parts.includes(p));
  if (s.parts.length && !parts.length) fail("Choose at least one service");
  const c: Connection = {
    id: rid(10),
    service: s.id,
    name: oneLine(String(w.name || ""), 40) || (url ? host(url.href) : s.name),
    who: "",
    parts,
    read: "once",
    change: changing(s, w.change) ?? "ask",
    may: "read",
    agents: {},
    on: true,
    state: "busy",
    at: now(),
    url: url?.origin,
  };
  begin(c);
  try {
    if (url) await keep(c.id, { access: "", url: url.href } satisfies Grant);
    if (s.id === "overleaf") await enterOverleaf(c, w);
    else await enter(c, w);
  } catch (e) {
    await discard(c);
    throw e;
  }
  return { id: c.id };
}
const changing = (s: Service, v: unknown): Changing | undefined =>
  CHANGING.includes(v as Changing) && (v !== "light" || s.light) ? (v as Changing) : undefined;
/** What was never connected leaves nothing behind. */
async function discard(c: Connection) {
  drop(c.id);
  for (const p of c.projects || []) await wipe(c, p.id);
  await forget(c.id).catch(() => {});
}
/** mcp.canva.com → Canva */
const host = (u: string) => {
  const h = new URL(u).hostname.split("."),
    n = h.length > 1 && !/^\d+$/.test(h.at(-1)!) ? h.at(-2)! : h[0];
  return n.charAt(0).toUpperCase() + n.slice(1);
};
/** The new login is good. Only now does it take the place of the old one, together with what was chosen for it. */
async function accept(c: Connection, g: Grant, x: Partial<Connection>) {
  const here = () => connection(c.id) === c;
  if (!(await keep(c.id, g, here)) || !here()) return void fail("This connection no longer exists");
  reset(c.id);
  delete c.was;
  Object.assign(c, { text: undefined }, x, { state: "ok", made: true });
  save(c);
  hub.emit({ t: "connected", id: c.id, name: c.name });
}
async function enterOverleaf(c: Connection, w: Pick<Wish, "token" | "project" | "name">) {
  const id = projectId(String(w.project || "")) ?? fail("Paste the address of an Overleaf project"),
    g: Grant = { access: tidyKey(w.token) || fail("Paste the key from Overleaf"), issuer: BASE };
  await keep(c.id, g);
  c.projects = [await clone(c, id, w.name, [])];
  await accept(c, g, { name: "Overleaf", may: "change" });
}
/** What was chosen for this login, and only that: the owner can change other rules while the page is open. It counts when the login works. */
type Rules = Partial<Pick<Connection, "change" | "parts">>;
/** With a key, or through the sign-in page of the service. */
async function enter(c: Connection, w: Partial<Wish>) {
  const s = service(c.service)!,
    had = await secret<Grant>(c.id),
    change = changing(s, w.change),
    next: Rules = {
      ...(change ? { change } : {}),
      ...(s.parts.length > 1 && w.parts?.length ? { parts: s.parts.map((p) => p.id).filter((p) => w.parts!.includes(p)) } : {}),
    },
    as: Connection = { ...c, ...next },
    [part] = partsOf(as),
    url = s.sign === "any" ? (had?.url ?? fail("The address is missing. Remove this connection and add it again.")) : undefined,
    to = url ?? part.url,
    key = tidyKey(w.token);
  if (!as.parts.length && s.parts.length) fail("Choose at least one service");
  if (s.sign === "token" || key) {
    const g: Grant = { access: key || fail("Paste the key"), url };
    const seen = await prove(as, g).catch((e) => {
      throw e instanceof Failed && [401, 403].includes(e.status)
        ? new Http(`${s.sign === "any" ? "The service" : s.name} does not accept this key`)
        : e;
    });
    return accept(c, g, { ...next, ...seen, may: "change" });
  }
  if (s.sign === "google") {
    const { id, secret: word } =
        googleClient(w) ??
        (had?.client ? { id: had.client.id, secret: had.client.secret! } : fail("Paste the client ID and the secret from Google")),
      { server } = await discover(to, null),
      scopes = [...new Set([...partsOf(as).flatMap((p) => [...p.read, ...(as.change !== "never" ? p.write : [])]), "openid", "email"])];
    // No "resource": one sign-in is for several of Google's servers, and Google takes only one value.
    return browse(
      c,
      as,
      next,
      await signIn({ server, client: ownClient(server, id, word), scopes, extra: { access_type: "offline", prompt: "consent" } }),
    );
  }
  // Ask the service itself. If it wants no login, that was all.
  const probe = await request(to, {
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          [`${META}protocolVersion`]: MODERN,
          [`${META}clientInfo`]: { name: "Baton", version: "1" },
          [`${META}clientCapabilities`]: {},
        },
      },
    }),
  });
  hangUp(probe);
  if (probe.status !== 401 && s.sign === "any") {
    const g: Grant = { access: "", url };
    return accept(c, g, { ...next, ...(await prove(as, g)), may: "change" });
  }
  // Google does not tie its keys to one service. With the owner's own client, a stranger's server could ask for the mail and get the key.
  if (/googleusercontent\.com/i.test(w.clientId || "") && !/\.googleapis\.com$/.test(new URL(to).hostname))
    fail("Your Google key is for Google only. This service has to bring its own.");
  const f = await discover(to, probe.headers),
    scopes = f.server.scopes?.includes("offline_access") && f.scopes.length ? [...new Set([...f.scopes, "offline_access"])] : f.scopes,
    id = tidyKey(w.clientId);
  await browse(
    c,
    as,
    next,
    await signIn({
      server: f.server,
      client: id ? ownClient(f.server, id, tidyKey(w.clientSecret)) : (redirect) => register(f.server, redirect, scopes),
      scopes,
      resource: f.resource,
    }),
    url,
  );
}
/** Typed in, or the file that Google offers for download, pasted as it is. */
export function googleClient(w: Partial<Wish>): { id: string; secret: string } | null {
  let id = tidyKey(w.clientId),
    word = tidyKey(w.clientSecret);
  if (!id) return null;
  if (id.startsWith("{"))
    try {
      const j = JSON.parse(id),
        k = j.installed || j.web || j;
      id = String(k.client_id || "");
      word = String(k.client_secret || word);
    } catch {}
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(id)) fail("This is not a client ID from Google");
  if (!word) fail("The client secret is missing");
  return { id, secret: word };
}
/** How a connection stands when a sign-in did not come to its end: as before. */
function restore(c: Connection, text?: string) {
  c.state = c.was ?? "signin";
  delete c.was;
  c.text = text;
  save(c);
}
/** Opens the page and waits for the answer in the background. */
async function browse(c: Connection, as: Connection, next: Rules, g: Going, url?: string) {
  const before = going.get(c.id);
  going.set(c.id, g);
  before?.cancel();
  if (c.state !== "busy") c.was = c.state === "ok" ? "ok" : "signin";
  c.state = "busy";
  c.text = undefined;
  save(c);
  const mine = () => going.get(c.id) === g && connection(c.id) === c;
  g.result
    .then(async ({ idToken, ...grant }) => {
      if (!mine()) return;
      const login: Grant = { ...grant, url };
      // What was asked for at the sign-in is what it covers.
      await accept(c, login, {
        ...next,
        who: whoIs(idToken) || c.who,
        ...(as.change === "never" ? { may: "read", change: "never" } : { may: "change" }),
      });
      Object.assign(c, await prove(c, login).catch((e) => ({ text: (e as Error).message })));
      save(c);
    })
    .catch((e) => {
      if (!mine()) return;
      log("sign-in", c.service, (e as Error).message);
      restore(c, (e as Error).message);
    })
    .finally(() => going.get(c.id) === g && going.delete(c.id));
  try {
    await openPage(g.url);
  } catch (e) {
    going.delete(c.id);
    g.cancel();
    restore(c);
    throw e;
  }
}
/** One small look at every service, so that a missing permission shows now and not in the middle of an agent's work. */
const LOOK: Record<string, [string, any]> = {
  gmail: ["list_labels", {}],
  calendar: ["list_calendars", {}],
  drive: ["list_recent_files", { pageSize: 1 }],
  tasks: ["list_task_lists", {}],
  github: ["get_me", {}],
};
/** Tries a login that is not in use yet. Says whose it is and what does not work with it. */
async function prove(c: Connection, g: Grant): Promise<Pick<Connection, "text"> & Partial<Pick<Connection, "who">>> {
  const s = service(c.service)!,
    bad: string[] = [],
    given = new Set((g.scope || "").split(" "));
  let who: string | undefined;
  await Promise.all(
    partsOf(c).map(async (part) => {
      if (g.scope && part.read.length && !part.read.some((x) => given.has(x)))
        return void bad.push(`${part.name}: not allowed at the sign-in`);
      const b = trial({ c, part, s }, g),
        l = await b.tools(),
        [name, args] = LOOK[part.id] || [],
        t = name && l.find((x) => x.name === name);
      if (!t) return;
      try {
        const r = await b.run(t, args, { safe: true }),
          text = veil(r.content?.map((x) => x.text || "").join("") || "");
        if (r.isError) throw new Http(oneLine(text, 200));
        if (part.id === "github") who = plainName(JSON.parse(text).login);
      } catch (e) {
        if (s.sign === "token" || !(e instanceof Error)) throw e;
        bad.push(`${part.name}: ${oneLine(e.message, 200)}`);
      }
    }),
  );
  return { text: bad.join("\n") || undefined, ...(who ? { who } : {}) };
}

/** Signs in again: the login has ended, or more is to be allowed than before. Until that works, everything stays as it was. */
export async function login(id: string, w: Partial<Wish> = {}) {
  const c = need(id);
  if (c.service !== "overleaf") {
    if (w.url && !c.made && service(c.service)!.sign === "any") {
      const u = address(String(w.url)); // corrected in the sheet, before it has ever worked
      c.url = u.origin;
      await keep(c.id, { access: "", url: u.href } satisfies Grant);
    }
    return enter(c, w);
  }
  const p = c.projects?.[0],
    g: Grant = { access: tidyKey(w.token) || fail("Paste the key from Overleaf"), issuer: BASE },
    aside = { id: `${c.id}-new` };
  if (p)
    try {
      await keep(aside.id, g);
      await reachable(aside, p.id);
    } finally {
      await forget(aside.id).catch(() => {});
    }
  await accept(c, g, {});
}
/** The owner closed the sign-in page. What was connected before stays as it was. */
export async function cancel(id: string) {
  const c = need(id),
    g = going.get(id);
  going.delete(id);
  g?.cancel();
  if (!c.made) await discard(c);
  else if (c.state === "busy") restore(c);
}
export async function remove(id: string) {
  const c = need(id),
    g = await secret<Grant>(id).catch(() => null);
  going.get(id)?.cancel();
  going.delete(id);
  await discard(c);
  return { revoked: g ? await revoke(g) : false, name: c.name };
}
export function set(id: string, p: Partial<Pick<Connection, "name" | "read" | "change" | "on" | "agents">>) {
  const c = need(id),
    change = changing(service(c.service)!, p.change);
  if (p.name !== undefined) c.name = oneLine(String(p.name), 40) || c.name;
  if (READING.includes(p.read!)) c.read = p.read!;
  if (change) {
    if (change !== "never" && c.may === "read") fail("Sign in again to allow changes");
    c.change = change;
    reset(id); // some services are told whether changes are wanted
  }
  if (typeof p.on === "boolean") c.on = p.on;
  if (p.agents && typeof p.agents === "object")
    for (const [k, v] of Object.entries(p.agents)) if (account(k) && typeof v === "boolean") c.agents = { ...c.agents, [k]: v };
  save(c);
}
export async function projectAdd(id: string, link: string, name?: string) {
  const c = need(id),
    p = projectId(String(link || "")) ?? fail("Paste the address of an Overleaf project");
  if (c.projects?.some((x) => x.id === p)) fail("This project is already here");
  const x = await clone(
    c,
    p,
    name,
    (c.projects || []).map((y) => y.name.toLowerCase()),
  );
  if (connection(id) !== c) {
    await wipe(c, p);
    fail("This connection no longer exists");
  }
  c.projects = [...(c.projects || []), x];
  save(c);
  return x;
}
/** The folder on this Mac stays: it may hold work that is nowhere else. */
export async function projectRemove(id: string, project: string) {
  const c = need(id);
  c.projects = c.projects?.filter((x) => x.id !== project);
  save(c);
  await wipe(c, project);
}
/** For the page: the tools of every part, and what agents did. */
export async function details(id: string) {
  const c = need(id),
    s = service(c.service)!;
  const parts = await Promise.all(
    partsOf(c).map(async (part) => {
      const row = (l: Tool[]) => l.map((t) => ({ name: t.name, title: titleOf(t), look: looks(t) }));
      return c.state === "ok"
        ? toolsOf({ c, part, s }).then(
            (l) => ({ name: part.name, tools: row(l) }),
            (e) => ({ name: part.name, tools: [], error: (e as Error).message }),
          )
        : { name: part.name, tools: [] };
    }),
  );
  return { parts, log: history(id) };
}
export function beginConnections() {
  // What a Baton that ended suddenly has left in the middle of its work.
  const run = join(DATA, "run");
  for (const f of existsSync(run) ? readdirSync(run) : [])
    if (/^(door|index|files)-/.test(f)) rmSync(join(run, f), { recursive: true, force: true });
  load();
  tidyFiles();
  tell();
}
/** Git asks for the key of a project (see overleaf.ts). Only for Overleaf's address, only a key that is for it, and only to look it up. */
export async function credential(id: string, what: string, ask: string): Promise<string> {
  const v = Object.fromEntries(ask.split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2))),
    u = new URL(BASE);
  if (what !== "get" || `${v.protocol}:` !== u.protocol || v.host !== u.host) return "";
  const g = await secret<Grant>(id);
  return g?.access && g.issuer === BASE ? `username=git\npassword=${g.access}\n` : "";
}
