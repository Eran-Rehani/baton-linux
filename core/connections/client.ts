// Talks to one MCP server over HTTPS. Finds out which generation of the protocol it speaks, keeps its list of tools, and passes the
// questions of the server on to the owner.
import { clip, log, now, shared, sleep } from "../util.ts";
import { VERSION } from "../version.ts";
import { Http, pieces, request, text, type Limits } from "./http.ts";
import { LEGACY, META, MODERN, events, headerValue, mirrored, type Form, type Reply, type Result, type Tool } from "./mcp.ts";

/** What the server said to a request, when it was an error. */
export class Failed extends Http {
  constructor(
    message: string,
    status: number,
    public code?: number,
    public data?: any,
  ) {
    super(message, status);
  }
}
/** It is not known whether the server did it. */
export class Unsure extends Http {}

const MAX = 40_000_000,
  KEEP = 30 * 60_000,
  /** More tools than this nobody can use, and their list would fill the memory. */ TOOLS = 1000;
/** How long a server may be silent, how long a tool may take (not counting the time the owner needs for an answer), and everything else. */
export const TIMES = { quiet: 180_000, tool: 30 * 60_000, rest: 60_000 };
export interface Opts {
  /** The address. It can contain a key, so it is asked for when it is needed. */ url(): Promise<string>;
  times?: typeof TIMES;
  /** Further headers, and the login. */ headers(): Promise<Record<string, string>>;
  /** The server refused the login in these headers. True: there is a new one, try again. */ refused(
    h: Record<string, string>,
  ): Promise<boolean>;
}
type Era = { modern: true } | { modern: false; version: string; session?: string };

export class McpClient {
  private era: Era | null = null;
  private meeting = shared<Era>();
  private listing = shared<Tool[]>();
  private list: { at: number; tools: Tool[] } | null = null;
  private n = 0;
  instructions = "";
  private times: typeof TIMES;
  constructor(private o: Opts) {
    this.times = o.times ?? TIMES;
  }

  /** Everything the server is asked goes through here. */
  private async post(
    era: Era | null,
    m: any,
    o: { signal?: AbortSignal; headers?: Record<string, string>; onInput?: (f: Form) => Promise<Reply> } = {},
  ): Promise<any> {
    const { quiet, tool, rest } = this.times,
      end = { at: now() + (m.method === "tools/call" ? tool : rest) },
      limits: Limits = { quiet, until: () => end.at };
    for (let again = false; ; again = true) {
      const h: Record<string, string> = {
        ...(await this.o.headers()),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...o.headers,
      };
      if (era?.modern !== false && m.method !== "initialize") {
        h["mcp-protocol-version"] = MODERN;
        h["mcp-method"] = m.method;
        if (m.params?.name) h["mcp-name"] = headerValue(String(m.params.name));
      } else if (era && !era.modern) {
        h["mcp-protocol-version"] = era.version;
        if (era.session) h["mcp-session-id"] = era.session;
      }
      const r = await request(await this.o.url(), {
        headers: h,
        body: JSON.stringify(m),
        signal: o.signal,
        timeout: Math.min(quiet, Math.max(0, end.at - now())),
      });
      if (r.status === 401 || r.status === 403) {
        const t = await text(r, 100_000, limits).catch(() => "");
        // 403 can also mean that this one thing is not allowed. Then a new login does not help.
        const scope = /insufficient_scope/.test(r.headers.get("www-authenticate") || "");
        if (r.status === 401 && !again && (await this.o.refused(h))) continue;
        const e = parse(t)?.error;
        throw new Failed(
          e?.message
            ? String(e.message)
            : scope
              ? "The sign-in does not cover this"
              : r.status === 401
                ? "Sign in again"
                : "The service does not allow this",
          r.status,
          e?.code,
          e?.data,
        );
      }
      return this.read(r, m, era, o, limits, end);
    }
  }
  private async read(
    r: Response,
    m: any,
    era: Era | null,
    o: { signal?: AbortSignal; onInput?: (f: Form) => Promise<Reply> },
    limits: Limits,
    end: { at: number },
  ): Promise<any> {
    if (m.id === undefined) return void (await text(r, 100_000, limits).catch(() => ""));
    const answer = (a: any) => {
      if (a.error)
        throw new Failed(String(a.error.message || "The service reported an error").slice(0, 2000), r.status, a.error.code, a.error.data);
      if (m.method === "initialize") return { ...a.result, session: r.headers.get("mcp-session-id") || undefined };
      return a.result;
    };
    if (!/^text\/event-stream/i.test(r.headers.get("content-type") || "")) {
      const t = await text(r, MAX, limits),
        a = parse(t);
      if (a && (a.result !== undefined || a.error)) return answer(a);
      const said = /^text\/plain/i.test(r.headers.get("content-type") || "") ? `: ${t.trim().slice(0, 200)}` : "";
      throw new Failed(
        r.status < 300
          ? "The service gave an answer that Baton does not understand"
          : r.status === 429
            ? "The service asks to slow down. Wait a moment."
            : `The service answered with an error (${r.status})${said}`,
        r.status,
      );
    }
    // A stream may bring news and questions first. It can also break off; then nobody knows what the server did.
    try {
      for await (const e of events(pieces(r, limits), MAX)) {
        const a = parse(e);
        if (!a) continue;
        if (a.id === m.id && (a.result !== undefined || a.error)) return answer(a);
        if (a.method && a.id !== undefined && era && !era.modern) {
          const since = now();
          await this.asked(era, a, o);
          end.at += now() - since; // a person may take their time
        }
      }
    } catch (e) {
      if (o.signal?.aborted || e instanceof Http) throw e;
    }
    throw new Unsure("The connection to the service broke off", r.status);
  }
  /** Before 2026-07-28 a server asked back in the middle of a request, and got the answer as a message of its own. */
  private async asked(era: Era, a: any, o: { signal?: AbortSignal; onInput?: (f: Form) => Promise<Reply> }) {
    let back: any = { error: { code: -32601, message: "Not supported" } };
    if (a.method === "ping") back = { result: {} };
    else if (a.method === "elicitation/create") back = { result: await this.elicit(a.params, o) };
    await this.post(era, { jsonrpc: "2.0", id: a.id, ...back }, { signal: o.signal, headers: {} }).catch((e) =>
      log("mcp answer", (e as Error).message),
    );
  }
  private async elicit(p: any, o: { onInput?: (f: Form) => Promise<Reply> }): Promise<Reply> {
    if (!o.onInput || (p?.mode && p.mode !== "form") || !p?.requestedSchema) return { action: "cancel" };
    return o.onInput({ message: String(p.message || ""), requestedSchema: p.requestedSchema });
  }

  private meta = () => ({
    [`${META}protocolVersion`]: MODERN,
    [`${META}clientInfo`]: { name: "Baton", version: VERSION },
    [`${META}clientCapabilities`]: { elicitation: { form: {} } },
  });
  private call(
    era: Era,
    method: string,
    params: any,
    o: { signal?: AbortSignal; headers?: Record<string, string>; onInput?: (f: Form) => Promise<Reply> } = {},
  ) {
    const id = ++this.n;
    // A closed connection means "stop" since 2026-07-28. Servers before that want to be told.
    if (!era.modern)
      o.signal?.addEventListener(
        "abort",
        () => this.post(era, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }).catch(() => {}),
        { once: true },
      );
    return this.post(
      era,
      { jsonrpc: "2.0", id, method, params: era.modern ? { ...params, _meta: { ...params._meta, ...this.meta() } } : params },
      o,
    );
  }
  /** The handshake of the older versions. */
  private async greet(version = LEGACY[0]): Promise<Era> {
    const r = await this.post(null, {
      jsonrpc: "2.0",
      id: ++this.n,
      method: "initialize",
      params: { protocolVersion: version, capabilities: { elicitation: { form: {} } }, clientInfo: { name: "Baton", version: VERSION } },
    });
    if (!LEGACY.includes(r?.protocolVersion) && r?.protocolVersion !== "2024-11-05")
      throw new Http("The service speaks a version of MCP that Baton does not know");
    const era: Era = { modern: false, version: r.protocolVersion, session: r.session };
    this.instructions = String(r.instructions || "").slice(0, 2000);
    await this.post(era, { jsonrpc: "2.0", method: "notifications/initialized" });
    return era;
  }
  private meet(): Promise<Era> {
    if (this.era) return Promise.resolve(this.era);
    return this.meeting(async () => {
      try {
        const era: Era = { modern: true },
          r = await this.call(era, "server/discover", {});
        if (r?.supportedVersions?.includes(MODERN)) {
          this.instructions = String(r.instructions || "").slice(0, 2000);
          return (this.era = era);
        }
        return (this.era = await this.greet(LEGACY.find((v) => r?.supportedVersions?.includes(v))));
      } catch (e) {
        // Servers of the older kind do not know the question and say so in many ways. Only a refused login and a failure end it here.
        if (!(e instanceof Failed) || e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500) throw e;
        return (this.era = await this.greet(LEGACY.find((v) => e.data?.supported?.includes(v))));
      }
    });
  }
  /**
   * A forgotten session is greeted again. 404 means that the request was not carried out, so it may be repeated. Some servers say 400
   * instead, which can mean many things; then only what looks is repeated.
   */
  private async inSession<T>(f: (era: Era) => Promise<T>, safe = true): Promise<T> {
    const era = await this.meet();
    try {
      return await f(era);
    } catch (e) {
      if (
        !(e instanceof Failed) ||
        era.modern ||
        !era.session ||
        !(e.status === 404 || (safe && e.status === 400 && /session/i.test(e.message)))
      )
        throw e;
      if (this.era === era) this.era = null;
      return f(await this.meet());
    }
  }

  tools(fresh = false): Promise<Tool[]> {
    if (!fresh && this.list && now() - this.list.at < KEEP) return Promise.resolve(this.list.tools);
    return this.listing(async () => {
      const out: Tool[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 30; i++) {
        const r = await this.inSession((era) => this.call(era, "tools/list", cursor ? { cursor } : {}));
        for (const t of r?.tools || []) {
          if (typeof t?.name !== "string" || !t.name || t.name.length > 200) continue;
          if (!mirrored(t.inputSchema)) {
            log("mcp: tool left out, its description breaks the rules:", t.name);
            continue;
          }
          // The description of the answers is left out: it is long, and nobody needs it.
          out.push({
            name: t.name,
            title: t.title,
            description: t.description && clip(String(t.description), 20_000),
            inputSchema: t.inputSchema || { type: "object" },
            annotations: t.annotations,
          });
        }
        cursor = r?.nextCursor || undefined;
        if (!cursor || out.length >= TOOLS) break;
      }
      this.list = { at: now(), tools: out.slice(0, TOOLS) };
      return this.list.tools;
    });
  }
  /**
   * Runs a tool. `safe`: it only looks, so it may be asked twice. For everything else a broken connection is reported as "not known",
   * never repeated.
   */
  async run(t: Tool, args: any, o: { signal?: AbortSignal; safe?: boolean; onInput?: (f: Form) => Promise<Reply> } = {}): Promise<Result> {
    let extra: any = {},
      renewed = false;
    const go = async (): Promise<any> => {
      const headers: Record<string, string> = {};
      for (const h of mirrored(t.inputSchema) || []) {
        const v = h.path.reduce((x: any, k) => x?.[k], args);
        if (v != null && typeof v !== "object") headers[`mcp-param-${h.name}`] = headerValue(String(v));
      }
      try {
        return await this.inSession(
          (era) => this.call(era, "tools/call", { name: t.name, arguments: args, ...extra }, { ...o, headers }),
          !!o.safe,
        );
      } catch (e) {
        // The tool wants other headers than its description said. The request was turned away, so it may be sent again. But the owner
        // and the rules have decided about the tool as it was: if anything else about it is new, the agent has to ask anew.
        if (!(e instanceof Failed) || e.code !== -32020 || renewed) throw e;
        renewed = true;
        const n = (await this.tools(true)).find((x) => x.name === t.name);
        if (!n || kind(n) !== kind(t))
          throw new Failed("This tool has changed. Look up its description and call it again", e.status, e.code);
        t = n;
        return go();
      }
    };
    const surely = async (): Promise<any> => {
      try {
        return await go();
      } catch (e) {
        if (o.signal?.aborted || !(e instanceof Http)) throw e;
        const open = e instanceof Failed ? [500, 502, 503, 504].includes(e.status) && e.code === undefined : !e.unsent;
        if ((e instanceof Failed && !open) || (o.safe && e.late)) throw e;
        if (o.safe) {
          await sleep(400);
          return go();
        }
        if (!open) throw e;
        throw new Unsure("The connection broke off. It is not known whether this was done; check before you try again.");
      }
    };
    for (let round = 0; ; round++) {
      const r = await surely();
      if (r?.resultType !== "input_required") return r || {};
      if (round > 5) throw new Http("The service asks again and again");
      extra = r.requestState !== undefined ? { requestState: r.requestState } : {};
      if (r.inputRequests) {
        extra.inputResponses = {};
        for (const [k, q] of Object.entries(r.inputRequests) as [string, any][]) {
          if (q?.method !== "elicitation/create") throw new Http("The service asks for something that Baton does not offer");
          extra.inputResponses[k] = await this.elicit(q.params, o);
        }
      } else await sleep(500);
    }
  }
}
/** What the rules and the owner's yes were about: what the tool does and what it takes. How it wants its headers does not matter. */
const kind = (t: Tool) =>
  JSON.stringify([t.annotations ?? null, t.inputSchema], (k, v) =>
    k === "x-mcp-header" && typeof v !== "object"
      ? undefined
      : v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v,
  );
const parse = (t: string): any => {
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
};
