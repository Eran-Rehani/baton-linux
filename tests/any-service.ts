// A scripted MCP server (2026-07-28) whose tools and answers a test chooses.
export interface Script {
  /** The key it wants. */ key?: string;
  tools: () => any[];
  call?: (name: string, args: any, req: Request, m: any) => any;
  /** Answers instead of the normal way when it gives something back. */
  raw?: (req: Request, m: any, u: URL) => Response | undefined | Promise<Response | undefined>;
}
export function anyService(o: Script) {
  const calls: { tool: string; args: any }[] = [],
    J = (x: any, status = 200, headers: any = {}) => Response.json(x, { status, headers });
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(req) {
      const u = new URL(req.url),
        m: any = req.method === "POST" && u.pathname.startsWith("/mcp") ? await req.json() : null,
        r = await o.raw?.(req, m, u);
      if (r) return r;
      if (!u.pathname.startsWith("/mcp")) return new Response("Not found", { status: 404 });
      if (o.key && req.headers.get("authorization") !== `Bearer ${o.key}`)
        return new Response("no", { status: 401, headers: { "www-authenticate": "Bearer" } });
      const ok = (x: any) => J({ jsonrpc: "2.0", id: m.id, result: { resultType: "complete", ...x } });
      if (m.method === "server/discover") return ok({ supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
      if (m.method === "tools/list") return ok({ tools: o.tools() });
      if (m.method !== "tools/call") return J({ jsonrpc: "2.0", id: m?.id, error: { code: -32601, message: "Method not found" } }, 404);
      const { name, arguments: args } = m.params,
        x = await o.call?.(name, args, req, m);
      if (x instanceof Response) return x;
      calls.push({ tool: name, args });
      return ok(x || { content: [{ type: "text", text: `${name} done` }] });
    },
  });
  return { url: `http://127.0.0.1:${srv.port}/mcp`, calls, stop: () => srv.stop(true) };
}
export const T = (name: string, properties: any = {}, annotations: any = {}, x: any = {}) => ({
  name,
  description: name,
  inputSchema: { type: "object", properties, ...x },
  annotations,
});
/** Its sign-in pages, as far as a login needs them. `token` answers what is asked at the desk that gives out keys. */
export const pages = (u: URL, req: Request, token: (f: URLSearchParams) => any, deny = false): Response | Promise<Response> | undefined => {
  const me = u.origin;
  if (u.pathname.startsWith("/.well-known/oauth-protected-resource"))
    return Response.json({ resource: `${me}/mcp`, authorization_servers: [me] });
  if (u.pathname === "/.well-known/oauth-authorization-server")
    return Response.json({
      issuer: me,
      authorization_endpoint: `${me}/authorize`,
      token_endpoint: `${me}/token`,
      registration_endpoint: `${me}/register`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  if (u.pathname === "/register") return Response.json({ client_id: "c1", token_endpoint_auth_method: "none" }, { status: 201 });
  if (u.pathname === "/authorize") {
    const b = new URL(u.searchParams.get("redirect_uri")!);
    b.searchParams.set("state", u.searchParams.get("state")!);
    deny ? b.searchParams.set("error", "access_denied") : b.searchParams.set("code", "code-1");
    return Response.redirect(b.href, 302);
  }
  if (u.pathname === "/token")
    return req.text().then(async (t) => {
      const x = await token(new URLSearchParams(t));
      return x instanceof Response ? x : Response.json({ token_type: "Bearer", expires_in: 3600, ...x });
    });
};
export const signInFirst = (u: URL) =>
  new Response("no", {
    status: 401,
    headers: { "www-authenticate": `Bearer resource_metadata="${u.origin}/.well-known/oauth-protected-resource/mcp"` },
  });
