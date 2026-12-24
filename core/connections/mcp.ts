// The Model Context Protocol, as far as Baton needs it on both sides: 2026-07-28 (every request stands alone) and the versions before it
// (a handshake first).
export const MODERN = "2026-07-28",
  /** Newest first. */ LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"],
  META = "io.modelcontextprotocol/";

export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: any;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
}
export interface Content {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; mimeType?: string; text?: string; blob?: string };
}
export interface Result {
  content?: Content[];
  structuredContent?: any;
  isError?: boolean;
}
/** A question of the service to the owner. */
export interface Form {
  message: string;
  requestedSchema: any;
}
export type Reply = { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" };

/** A header carries plain ASCII only; everything else travels as Base64. */
export const headerValue = (s: string) =>
  /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(s) && !/^=\?base64\?.*\?=$/.test(s)
    ? s
    : `=?base64?${Buffer.from(s).toString("base64")}?=`;
export const fromHeader = (s: string) => {
  const m = s.match(/^=\?base64\?(.*)\?=$/);
  return m ? Buffer.from(m[1], "base64").toString("utf8") : s;
};

/** Parameters that a tool wants repeated as headers. Null when its description breaks the rules; such a tool may not be used. */
export function mirrored(schema: any): { name: string; path: string[] }[] | null {
  const out: { name: string; path: string[] }[] = [],
    names = new Set<string>();
  let bad = false;
  const walk = (s: any, path: string[], reachable: boolean, depth: number) => {
    if (!s || typeof s !== "object" || depth > 12) return;
    if (Array.isArray(s)) return s.forEach((x) => walk(x, path, false, depth + 1));
    if ("x-mcp-header" in s && typeof s["x-mcp-header"] !== "object") {
      const n = s["x-mcp-header"];
      if (
        !reachable ||
        !path.length ||
        typeof n !== "string" ||
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(n) ||
        !["string", "integer", "boolean"].includes(s.type) ||
        names.has(n.toLowerCase())
      )
        bad = true;
      else {
        names.add(n.toLowerCase());
        out.push({ name: n, path });
      }
    }
    for (const [k, v] of Object.entries(s))
      if (k === "properties" && v && typeof v === "object")
        for (const [p, x] of Object.entries(v)) walk(x, [...path, p], reachable, depth + 1);
      else if (v && typeof v === "object" && !["default", "examples", "enum", "const"].includes(k)) walk(v, path, false, depth + 1);
  };
  walk(schema, [], true, 0);
  return bad ? null : out;
}
/** The events of a text/event-stream, one at a time. Every character is looked at once, also in a line of many megabytes. */
export async function* events(body: AsyncIterable<Uint8Array>, max: number): AsyncGenerator<string> {
  const d = new TextDecoder();
  let line: string[] = [],
    data: string[] = [],
    size = 0,
    cr = false;
  const end = (l: string): string | null => {
    if (l === "") {
      const v = data.length ? data.join("\n") : null;
      data = [];
      return v;
    }
    if (l.startsWith("data:")) data.push(l.slice(l[5] === " " ? 6 : 5));
    return null;
  };
  for await (const c of body) {
    if ((size += c.length) > max) throw new Error("The answer is too large");
    let s = d.decode(c, { stream: true });
    if (cr && s) {
      if (s[0] === "\n") s = s.slice(1); // the second half of a line end that was split between two pieces
      cr = false;
    }
    let from = 0;
    for (const m of s.matchAll(/\r\n|\n|\r/g)) {
      line.push(s.slice(from, m.index));
      const v = end(line.join(""));
      line = [];
      from = m.index + m[0].length;
      if (v != null) yield v;
    }
    cr = s.endsWith("\r");
    if (from < s.length) line.push(s.slice(from));
  }
  if (line.length) end(line.join(""));
  const v = end("");
  if (v != null) yield v;
}
