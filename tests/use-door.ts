// What the scripted agents do when a message begins with "mcp ": they call a tool of the server they were given. "mcp old " does it the way
// of the older protocol.
export async function useDoor(url: string, authorization: string, text: string, stop?: AbortSignal): Promise<string> {
  const old = text.startsWith("mcp old "),
    [name, ...rest] = text.slice(old ? 8 : 4).split(" "),
    args = rest.length ? JSON.parse(rest.join(" ")) : {},
    id = Math.floor(Math.random() * 1e9),
    v = "2026-07-28",
    r = await fetch(url, {
      method: "POST",
      signal: stop,
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(old ? { "mcp-protocol-version": "2025-06-18" } : { "mcp-protocol-version": v, "mcp-method": "tools/call", "mcp-name": name }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            progressToken: "p",
            ...(old ? {} : { "io.modelcontextprotocol/protocolVersion": v, "io.modelcontextprotocol/clientCapabilities": {} }),
          },
        },
      }),
    });
  if (!/event-stream/.test(r.headers.get("content-type") || "")) return `HTTP ${r.status} ${await r.text()}`;
  const l = (await r.text())
      .split("\n")
      .filter((x) => x.startsWith("data:"))
      .map((x) => JSON.parse(x.slice(5))),
    a = l.find((x) => x.id === id)?.result,
    beats = l.filter((x) => x.method === "notifications/progress").length;
  return `${a?.isError ? "ERROR " : ""}${(a?.content || []).map((c: any) => c.text ?? `[${c.type}]`).join("\n")}${beats ? `\n(${beats} beats)` : ""}`;
}
