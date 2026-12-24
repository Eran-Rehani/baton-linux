// Signing in at a service, as the MCP authorization rules (2026-07-28) want it: the server names who signs people in, Baton checks that
// this is one and the same everywhere, sends the owner's browser there, and takes the answer on an address of this Mac.
import { createHash, timingSafeEqual } from "node:crypto";
import { now, rid } from "../util.ts";
import { Http, address, helper, json, request, text } from "./http.ts";
import { plainName } from "./shape.ts";

/** Who signs people in. */
export interface Server {
  issuer: string;
  authorize: string;
  token: string;
  register?: string;
  revoke?: string;
  /** Ways to prove who the program is. */ auth: string[];
  /** The answer names its issuer. */ iss: boolean;
  scopes?: string[];
}
/** How the service knows Baton. */
export interface Client {
  id: string;
  secret?: string;
  auth: "none" | "post" | "basic";
}
/** A login. Kept in the Keychain only. */
export interface Grant {
  access: string;
  refresh?: string;
  until?: number;
  scope?: string;
  client?: Client;
  issuer?: string;
  token?: string;
  revoke?: string;
  resource?: string;
  /** For servers that were entered by hand: the whole address, which can contain a key. */ url?: string;
}
/** The login is no longer valid: only the owner can help. */
export class SignIn extends Http {}

const same = (a: unknown, b: string) => typeof a === "string" && a.replace(/\/$/, "") === b.replace(/\/$/, "");
/** One value of a WWW-Authenticate header. */
export const challenge = (h: string | null, key: string) => h?.match(new RegExp(`\\b${key}="([^"]*)"`, "i"))?.[1];

// ---------------------------------------------------------------- finding out where to sign in
export interface Found {
  server: Server;
  resource: string;
  scopes: string[];
}
/** Asks the service itself. `hint`: its refusal of a request without a login. */
export async function discover(url: string, hint: Headers | null): Promise<Found> {
  const u = address(url),
    www = hint?.get("www-authenticate") ?? null,
    path = u.pathname.replace(/\/$/, ""),
    named = challenge(www, "resource_metadata"),
    tries = named ? [helper(named, url)] : [];
  if (!named) {
    if (path) tries.push(`${u.origin}/.well-known/oauth-protected-resource${u.pathname}`);
    tries.push(`${u.origin}/.well-known/oauth-protected-resource`);
  }
  let doc: any = null;
  for (const t of tries) {
    const r = await json(t);
    if (r.status === 200 && r.body?.authorization_servers?.length) {
      doc = r.body;
      break;
    }
  }
  // Its own address, or a part of it that contains this one. Anything else could be a trap that asks for someone else's login.
  if (doc) {
    const x = address(String(doc.resource || url));
    if (x.origin !== u.origin || !(u.pathname + "/").startsWith(x.pathname.replace(/\/?$/, "/")))
      throw new Http("The service describes another address");
  }
  const issuer = doc ? helper(doc.authorization_servers[0], url) : u.origin, // older servers are their own sign-in
    scope = challenge(www, "scope");
  return {
    server: await metadata(issuer),
    resource: doc ? String(doc.resource || u.href) : u.href,
    scopes: scope ? scope.split(" ").filter(Boolean) : Array.isArray(doc?.scopes_supported) ? doc.scopes_supported.map(String) : [],
  };
}
export async function metadata(issuer: string): Promise<Server> {
  const u = address(issuer),
    path = u.pathname.replace(/\/$/, "");
  for (const t of path
    ? [
        `${u.origin}/.well-known/oauth-authorization-server${path}`,
        `${u.origin}/.well-known/openid-configuration${path}`,
        `${u.origin}${path}/.well-known/openid-configuration`,
      ]
    : [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`]) {
    const { status, body: m } = await json(t);
    if (status !== 200 || !m?.authorization_endpoint || !m.token_endpoint) continue;
    if (!same(m.issuer, issuer)) throw new Http("The sign-in page claims to be another one");
    if (!m.code_challenge_methods_supported?.includes("S256")) throw new Http("This service has no safe sign-in for programs");
    return {
      issuer: String(m.issuer),
      authorize: helper(m.authorization_endpoint, issuer),
      token: helper(m.token_endpoint, issuer),
      register: m.registration_endpoint ? helper(m.registration_endpoint, issuer) : undefined,
      revoke: m.revocation_endpoint ? helper(m.revocation_endpoint, issuer) : undefined,
      auth: m.token_endpoint_auth_methods_supported || ["client_secret_basic"],
      iss: m.authorization_response_iss_parameter_supported === true,
      scopes: m.scopes_supported,
    };
  }
  throw new Http("This service offers no sign-in that programs can use. If it gives out keys, use one of those.");
}
const way = (auth: string[], secret: boolean): Client["auth"] =>
  !secret ? "none" : auth.includes("client_secret_post") ? "post" : "basic";
export const ownClient = (s: Server, id: string, secret?: string): Client => ({
  id,
  secret: secret || undefined,
  auth: way(s.auth, !!secret),
});
/** Introduces Baton to a service that takes new programs without further ado. */
export async function register(s: Server, redirect: string, scopes: string[]): Promise<Client> {
  if (!s.register) throw new Http("This service wants to know its programs beforehand: enter a client ID");
  const open = s.auth.includes("none"),
    { status, body: r } = await json(s.register, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Baton",
        application_type: "native",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: open ? "none" : s.auth.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic",
        ...(scopes.length ? { scope: scopes.join(" ") } : {}),
      }),
    });
  if (status > 299 || !r?.client_id) throw new Http(`The service did not accept Baton${why(r)}`, status);
  const m = r.token_endpoint_auth_method;
  return {
    id: String(r.client_id),
    secret: r.client_secret ? String(r.client_secret) : undefined,
    auth:
      m === "none" || !r.client_secret
        ? "none"
        : m === "client_secret_post"
          ? "post"
          : m === "client_secret_basic"
            ? "basic"
            : way(s.auth, true),
  };
}
/** What the service says went wrong, short and on one line. */
const why = (r: any) => {
  const s = String(r?.error_description || r?.error || "").replace(/[^\x20-\x7e\u00a0-\uffff]+/g, " ");
  return s ? `: ${s.slice(0, 200)}` : "";
};

// ---------------------------------------------------------------- the browser's part
const PAGE = (title: string, text: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>Baton</title><meta name="viewport" content="width=device-width"><style>body{font:16px/1.5 -apple-system,sans-serif;display:grid;place-content:center;height:90vh;text-align:center;color:#1c1c1e;background:#fff}b{font-size:20px}p{color:#6e6e73;margin:.4em}@media(prefers-color-scheme:dark){body{color:#f2f2f7;background:#1c1c1e}p{color:#98989d}}</style><b>${title}</b><p>${text}</p>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    },
  );
const alike = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export interface Going {
  /** The page to open. */ url: string;
  result: Promise<Grant & { idToken?: string }>;
  cancel(): void;
}
/**
 * One sign-in. The answer is taken on 127.0.0.1 at a free port, only with the secret word of this attempt, and only once. The code in it
 * is worth nothing without the verifier, which never leaves this process.
 */
export async function signIn(o: {
  server: Server;
  /** The client, or how to get one for the address that answers are taken on. */ client: Client | ((redirect: string) => Promise<Client>);
  scopes: string[];
  resource?: string;
  /** Peculiarities of a service. */ extra?: Record<string, string>;
  wait?: number;
}): Promise<Going> {
  const state = rid(32),
    verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url"),
    s = o.server;
  let ok!: (v: Grant) => void,
    no!: (e: Error) => void,
    over = false;
  const result = new Promise<Grant>((a, b) => ((ok = a), (no = b)));
  result.catch(() => {}); // it may end before anybody waits for it
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    development: false,
    error: () => new Response("", { status: 500 }),
    async fetch(req) {
      const u = new URL(req.url),
        q = u.searchParams;
      if (u.pathname !== "/callback" || req.method !== "GET") return new Response("", { status: 404 });
      if (over || !alike(q.get("state") || "", state)) return PAGE("This sign-in is no longer open", "Start again in Baton.");
      const iss = q.get("iss");
      // Someone else's answer must not be mixed into this one, and nothing it says is shown.
      if (iss != null ? iss !== s.issuer : s.iss) return finish(new Http("The answer did not come from the sign-in page of this service"));
      const code = q.get("code");
      if (!code)
        return finish(
          new Http(q.get("error") === "access_denied" ? "You declined at the service" : `The service refused${why(Object.fromEntries(q))}`),
        );
      over = true; // a code is used once
      try {
        const g = await token(
          s,
          client,
          { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier },
          o.resource,
        );
        return finish(null, g);
      } catch (e) {
        return finish(e as Error);
      }
    },
  });
  const redirect = `http://127.0.0.1:${srv.port}/callback`,
    timer = setTimeout(() => finish(new Http("Nobody signed in. Try again.")), o.wait ?? 600_000),
    finish = (e: Error | null, g?: Grant) => {
      over = true;
      clearTimeout(timer);
      setTimeout(() => srv.stop(true), 400); // the browser still gets its page
      e ? no(e) : ok(g!);
      return e
        ? PAGE("That did not work", "Baton shows what went wrong.")
        : PAGE("Connected", "You can close this page and return to Baton.");
    };
  let client: Client;
  try {
    client = typeof o.client === "function" ? await o.client(redirect) : o.client;
  } catch (e) {
    finish(e as Error);
    throw e;
  }
  const u = new URL(s.authorize);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.id,
    redirect_uri: redirect,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...(o.scopes.length ? { scope: o.scopes.join(" ") } : {}),
    ...(o.resource ? { resource: o.resource } : {}),
    ...o.extra,
  }))
    u.searchParams.set(k, v);
  return { url: u.href, result, cancel: () => void finish(new Http("Cancelled")) };
}

// ---------------------------------------------------------------- keys
const form = (s: Pick<Server, "token">, c: Client, p: Record<string, string>) => ({
  method: "POST",
  headers: {
    "content-type": "application/x-www-form-urlencoded",
    ...(c.auth === "basic"
      ? { authorization: `Basic ${Buffer.from(`${encodeURIComponent(c.id)}:${encodeURIComponent(c.secret || "")}`).toString("base64")}` }
      : {}),
  },
  body: new URLSearchParams({
    ...p,
    ...(c.auth === "basic" ? {} : { client_id: c.id }),
    ...(c.auth === "post" ? { client_secret: c.secret! } : {}),
  }).toString(),
});
async function token(
  s: Pick<Server, "token" | "issuer" | "revoke">,
  c: Client,
  p: Record<string, string>,
  resource?: string,
): Promise<Grant> {
  const { status, body: r } = await json(s.token, form(s, c, { ...p, ...(resource ? { resource } : {}) }));
  if (status > 299 || !r?.access_token) {
    if (r?.error === "invalid_grant" || r?.error === "invalid_client" || r?.error === "unauthorized_client")
      throw new SignIn(`Sign in again${why(r)}`, status);
    throw new Http(`The service gave no access${why(r)}`, status);
  }
  if (r.token_type && !/^bearer$/i.test(r.token_type)) throw new Http("The service gave a kind of access that Baton does not know");
  return {
    access: String(r.access_token),
    refresh: r.refresh_token ? String(r.refresh_token) : p.refresh_token,
    until: +r.expires_in > 0 ? now() + r.expires_in * 1000 : undefined,
    scope: r.scope ? String(r.scope) : undefined,
    client: c,
    issuer: s.issuer,
    token: s.token,
    revoke: s.revoke,
    resource,
    ...(r.id_token ? { idToken: String(r.id_token) } : {}),
  };
}
/** A fresh key from the lasting one. Throws SignIn when only a new sign-in helps. */
export async function renew(g: Grant): Promise<Grant> {
  if (!g.refresh || !g.client || !g.token) throw new SignIn("Sign in again");
  const { idToken: _, ...n } = (await token(
    { token: g.token, issuer: g.issuer!, revoke: g.revoke },
    g.client,
    { grant_type: "refresh_token", refresh_token: g.refresh },
    g.resource,
  )) as any;
  return { ...n, scope: n.scope ?? g.scope };
}
/** Tells the service that the login is no longer wanted. If that fails, the owner can still end it there. */
export async function revoke(g: Grant): Promise<boolean> {
  if (!g.revoke || !g.client) return false;
  try {
    const r = await request(g.revoke, { ...form({ token: "" }, g.client, { token: g.refresh || g.access }), timeout: 6000 });
    await text(r, 100_000).catch(() => "");
    return r.status < 300;
  } catch {
    return false;
  }
}
/** The address a person signed in with, from the note that came together with the key, straight from the service. */
export const whoIs = (idToken?: string): string => {
  try {
    const p = JSON.parse(Buffer.from(idToken!.split(".")[1], "base64url").toString("utf8"));
    return plainName(p.email || p.name);
  } catch {
    return "";
  }
};
