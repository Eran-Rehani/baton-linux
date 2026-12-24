import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { T, anyService } from "./any-service.ts";
process.env.BATON_DATA = mkdtempSync(join(tmpdir(), "baton-unit-"));
process.env.BATON_SECRETS = join(process.env.BATON_DATA, "vault/secrets.json");
process.env.BATON_KEEP_AGAIN = "40";
mkdirSync(join(process.env.BATON_DATA, "vault"));
const { cardDiff, dialog, fields, honest, lasting, problem, signature, tidy, human } = await import("../core/connections/shape.ts"),
  { events, fromHeader, headerValue, mirrored } = await import("../core/connections/mcp.ts"),
  { challenge, whoIs } = await import("../core/connections/oauth.ts"),
  { Http, address, helper, json } = await import("../core/connections/http.ts"),
  { McpClient, Unsure } = await import("../core/connections/client.ts"),
  { SERVICES, mayUse, service } = await import("../core/connections/catalog.ts"),
  { projectId } = await import("../core/connections/overleaf.ts"),
  { googleClient } = await import("../core/connections/connect.ts"),
  secrets = await import("../core/connections/secrets.ts");
const tool = (name: string, properties: any = {}, x: any = {}) => ({
  name,
  inputSchema: { type: "object", properties },
  annotations: {},
  ...x,
});

describe("protocol", () => {
  test("a stream is read the same way however it is cut into pieces", async () => {
    const s = ': hi\r\n\r\nevent: message\r\ndata: {"a":1}\r\n\r\ndata: one\ndata: two\n\ndata:x\r\rid: 3\ndata: שלום ✓\n\ndata: last';
    const all = Buffer.from(s),
      read = async (step: number) => {
        const out: string[] = [];
        const body = new ReadableStream({
          start(c) {
            for (let i = 0; i < all.length; i += step) c.enqueue(all.subarray(i, i + step));
            c.close();
          },
        });
        for await (const e of events(body as any, 1e6)) out.push(e);
        return out;
      };
    for (const step of [1, 2, 3, 5, 7, 1000]) expect(await read(step)).toEqual(['{"a":1}', "one\ntwo", "x", "שלום ✓", "last"]);
  });
  test("a line of 30 MB in small pieces takes no more than a moment", async () => {
    const piece = Buffer.from("y".repeat(16_384));
    let n = 0;
    const body = new ReadableStream({
        pull(c) {
          if (!n) c.enqueue(Buffer.from("data: "));
          if (++n <= 1830) c.enqueue(piece);
          else {
            c.enqueue(Buffer.from("\n\n"));
            c.close();
          }
        },
      }),
      t = performance.now();
    let len = 0;
    for await (const e of events(body as any, 40e6)) len = e.length;
    expect(len).toBe(1830 * 16_384);
    expect(performance.now() - t).toBeLessThan(1500);
  });
  test("too much is refused", async () => {
    const body = new Response("data: " + "x".repeat(2000)).body!;
    await expect(
      (async () => {
        for await (const _ of events(body as any, 1000));
      })(),
    ).rejects.toThrow("too large");
  });
  test("header values", () => {
    for (const [v, h] of [
      ["us-west1", "us-west1"],
      ["Hello, 世界", "=?base64?SGVsbG8sIOS4lueVjA==?="],
      [" padded ", "=?base64?IHBhZGRlZCA=?="],
      ["line1\nline2", "=?base64?bGluZTEKbGluZTI=?="],
      ["=?base64?literal?=", "=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?="],
    ]) {
      expect(headerValue(v)).toBe(h); // the examples of the specification
      expect(fromHeader(h)).toBe(v);
    }
  });
  test("parameters repeated as headers: only where the rules allow it", () => {
    const at = (s: any) => mirrored({ type: "object", properties: s });
    expect(
      at({
        a: { type: "string", "x-mcp-header": "Region" },
        b: { type: "object", properties: { c: { type: "integer", "x-mcp-header": "N" } } },
      }),
    ).toEqual([
      { name: "Region", path: ["a"] },
      { name: "N", path: ["b", "c"] },
    ]);
    for (const bad of [
      { a: { type: "number", "x-mcp-header": "R" } },
      { a: { type: "string", "x-mcp-header": "" } },
      { a: { type: "string", "x-mcp-header": "a\r\nb" } },
      { a: { type: "string", "x-mcp-header": "R" }, b: { type: "string", "x-mcp-header": "r" } },
      { a: { type: "array", items: { type: "string", "x-mcp-header": "R" } } },
      { a: { anyOf: [{ type: "string", "x-mcp-header": "R" }] } },
    ])
      expect(at(bad)).toBeNull();
    expect(at({ "x-mcp-header": { type: "string" } })).toEqual([]); // a parameter that happens to have this name
  });
  test("the refusal of a request without a login", () => {
    const h = 'Bearer realm="OAuth", resource_metadata="https://x.example/.well-known/y", scope="read write"';
    expect(challenge(h, "resource_metadata")).toBe("https://x.example/.well-known/y");
    expect(challenge(h, "scope")).toBe("read write");
    expect(challenge(null, "scope")).toBeUndefined();
    expect(whoIs(`a.${Buffer.from('{"email":"a@b.c"}').toString("base64url")}.c`)).toBe("a@b.c");
    expect(whoIs("nonsense")).toBe("");
  });
});
describe("addresses", () => {
  test("only HTTPS, or this Mac", () => {
    expect(address("https://mcp.example.com/mcp#x").href).toBe("https://mcp.example.com/mcp");
    expect(address("http://localhost:23120/mcp").port).toBe("23120");
    for (const u of [
      "http://example.com",
      "http://127.0.0.1.example.com",
      "file:///etc/hosts",
      "https://a:b@example.com",
      "",
      "javascript:alert(1)",
    ])
      expect(() => address(u)).toThrow();
    expect(() => helper("http://127.0.0.1:9/token", "https://example.com/mcp")).toThrow("on this Mac");
    expect(helper("http://127.0.0.1:9/token", "http://127.0.0.1:9/mcp")).toBe("http://127.0.0.1:9/token");
  });
  test("Overleaf projects and Google's client", () => {
    const id = "0123456789abcdef01234567";
    for (const s of [
      id,
      `https://www.overleaf.com/project/${id}`,
      `https://www.overleaf.com/project/${id}?x=1#y`,
      `https://git.overleaf.com/${id}`,
      `git clone https://git@git.overleaf.com/${id}`,
      ` ${id.toUpperCase()} `,
    ])
      expect(projectId(s)).toBe(id);
    for (const s of ["", "https://www.overleaf.com/read/abcdefghijkl", id + "0", id.slice(1), "https://evil.example/?u=" + id + "x"])
      expect(projectId(s)).toBeNull();
    expect(googleClient({ clientId: ' "1-a.apps.googleusercontent.com" ', clientSecret: "s" })).toEqual({
      id: "1-a.apps.googleusercontent.com",
      secret: "s",
    });
    expect(() => googleClient({ clientId: "1-a.apps.googleusercontent.com" })).toThrow("secret is missing");
    expect(() => googleClient({ clientId: "1-a.apps.googleusercontent.com.evil.example", clientSecret: "s" })).toThrow();
    expect(googleClient({})).toBeNull();
  });
});
describe("rules", () => {
  test("the company's account needs an explicit yes, everyone else has one", () => {
    const uni = { id: "h", group: "institutional" },
      own = { id: "c", group: "personal" };
    expect([mayUse({ agents: {} }, own), mayUse({ agents: {} }, uni)]).toEqual([true, false]);
    expect([mayUse({ agents: { c: false } }, own), mayUse({ agents: { h: true } }, uni)]).toEqual([false, true]);
  });
  test("a yes for the whole session is offered for harmless and for bounded things only", () => {
    const quiet = { annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } };
    const text = { type: "string" },
      file = { spreadsheetId: text },
      repo = { owner: text, repo: text, method: text, commentNodeID: text },
      at = { owner: "me", repo: "report" },
      key = (t: any, a: any) => lasting(t, a)?.key;
    expect(lasting(tool("create_draft", {}, quiet), {})?.label).toBe("Always in this session");
    expect(lasting(tool("update_values", file), { spreadsheetId: "S" })).toMatchObject({
      label: "Always for this file",
      hint: "Update values. In this session, and nothing else.",
    });
    expect(lasting(tool("push_files", repo), at)?.label).toBe("Always for this repository");
    // One yes fits one tool, one way of using it and one target.
    const all = [
      key(tool("update_values", file), { spreadsheetId: "S" }),
      key(tool("update_values", file), { spreadsheetId: "T" }),
      key(tool("format_cells", file), { spreadsheetId: "S" }),
      key(tool("push_files", repo), at),
      key(tool("push_files", repo), { ...at, repo: "other" }),
      key(tool("label_write", repo), { ...at, method: "create" }),
      key(tool("label_write", repo), { ...at, method: "update" }),
      key(tool("read", {}, quiet), {}),
    ];
    expect(all.every(Boolean)).toBe(true);
    expect(new Set(all).size).toBe(all.length);
    // The same tool that deletes, an id that is valid everywhere, and a parameter that the tool does not know.
    expect(lasting(tool("label_write", repo), { ...at, method: "delete" })).toBeNull();
    expect(lasting(tool("discussion_comment_write", repo), { ...at, method: "update", commentNodeID: "x" })).toBeNull();
    expect(lasting(tool("create_event", {}), { page_id: "P1" })).toBeNull();
    for (const n of [
      "send_message",
      "reply",
      "forward",
      "share_file",
      "trash_file",
      "delete_event",
      "merge_pull_request",
      "respond_to_event",
      "remove_membership",
      "mark_thread_spam",
      "apply_sensitive_thread_label",
      "update_file", // moving a file into a shared folder shares it
      "copy_file",
      "upload_file_revision",
      "actions_run_trigger",
    ])
      expect(lasting(tool(n, {}, quiet), { fileId: "x", owner: "a", repo: "b" })).toBeNull();
    expect(lasting(tool("something"), {})).toBeNull(); // says nothing about itself
  });
  test("every tool of Google that always ends in Google's question is one that others notice or that cannot be undone", () => {
    const g = service("google")!;
    for (const n of ["send_message", "reply", "forward", "trash_file", "trash_thread", "share_file", "delete_event"])
      expect(g.asks!.test(n)).toBe(true);
    for (const n of [
      "create_draft",
      "create_event",
      "update_event",
      "update_doc",
      "label_thread",
      "create_file",
      "send_message_x",
      "delete_label",
    ])
      expect(g.asks!.test(n)).toBe(false);
    for (const s of SERVICES) for (const p of s.parts) if (p.url) expect(p.url).toStartWith("https://");
    const page = service("github")!.page!;
    expect(page(false)).toContain("contents=read");
    expect(page(false)).not.toContain("=write");
    expect(page(true)).toContain("contents=write");
    expect(service("github")!.headers!(false)["X-MCP-Readonly"]).toBe("true");
  });
});
describe("cards", () => {
  test("every value is there, and nothing looks like something else", () => {
    expect(
      fields({
        body: "b",
        subject: "s",
        bcc: ["x@y", "z@y"],
        to: "t",
        description: "",
        none: null,
        list: [],
        n: 0,
        no: false,
        gone: undefined,
      }),
    ).toEqual([
      ["To", "t"],
      ["Bcc", "x@y, z@y"],
      ["Subject", "s"],
      ["Body", "b"],
      ["Description", "(empty)"],
      ["None", "(empty)"],
      ["List", "(empty)"],
      ["N", "0"],
      ["No", "false"],
    ]);
    expect(honest("abc\u202egpj.exe\u200b")).toBe("abc⟨U+202E⟩gpj.exe⟨U+200B⟩");
    expect(honest("שלום\u200f, two\nlines\tand a tab")).toBe("שלום\u200f, two\nlines\tand a tab");
    const data = Buffer.from("z".repeat(3000)).toString("base64"),
      [[, v]] = fields({ attachments: [{ filename: "a.pdf", content: data }] });
    expect(v).toContain("a.pdf");
    expect(v).toContain("⟨data, 3 kB⟩");
    const trick = "A".repeat(5000) + " and now the real text";
    expect(fields({ body: trick })[0][1]).toBe(trick); // only what is data from end to end is shown as data
    expect(fields({ ["x\u202e" + "k".repeat(200)]: "v" })[0][0]).toMatch(/^X⟨U\+202E⟩k+…$/);
    const long = "A sentence that is long. ".repeat(400);
    expect(fields({ body: long })[0][1]).toBe(long); // text is never shortened
    expect(human("spreadsheetId")).toBe("Spreadsheet id");
  });
  test("signatures and plain mistakes", () => {
    const t = {
      ...tool("find", { q: { type: "string" }, n: { type: ["integer", "null"] } }),
      description: "Finds e.g. letters by Dr. Who. And more.",
    };
    t.inputSchema.required = ["q"] as any;
    expect(signature(t as any)).toBe("find(q, n?) · Finds e.g. letters by Dr. Who.");
    expect(problem(t as any, { q: "x", n: null })).toBeNull();
    expect(problem(t as any, { q: 1 })).toBe("q has to be of type string");
    expect(problem(t as any, { q: "x", z: 1 })).toBe("Unknown parameter: z");
    expect(
      problem({ name: "x", inputSchema: { type: "object", properties: { a: {} }, additionalProperties: true } } as any, { z: 1 }),
    ).toBeNull();
  });
  test("questions of a service become cards, and the answers go back in its own words", () => {
    const f = (properties: any) => dialog({ message: "m", requestedSchema: { type: "object", properties } });
    const yes = f({
      approval_choice: {
        type: "string",
        enum: ["DENY_ONCE", "ALLOW_TOOL_ALWAYS", "ALLOW_ONCE"],
        enumNames: ["Don't allow", "Always", "Allow once"],
      },
    });
    expect(yes.card.choices.map((c) => [c.id, c.label, c.kind])).toEqual([
      ["v2", "Allow once", "allow"],
      ["v1", "Always", "always"],
      ["deny", "Don't allow", "deny"],
    ]);
    expect(yes.reply({ choice: "v2" })).toEqual({ action: "accept", content: { approval_choice: "ALLOW_ONCE" } });
    expect(yes.reply({ choice: "deny" })).toEqual({ action: "accept", content: { approval_choice: "DENY_ONCE" } });
    for (const c of ["ok", "v9", "vx", "", "cancel"]) expect(yes.reply({ choice: c })).toEqual({ action: "cancel" }); // never a yes by mistake
    const q = f({
      name: { type: "string", title: "Name" },
      age: { type: "integer" },
      sure: { type: "boolean" },
      pick: { oneOf: [{ const: "#f00", title: "Red" }] },
      many: { type: "array", items: { enum: ["a_b", "c"] } },
    });
    expect(q.card.type).toBe("question");
    expect(q.card.questions!.map((x) => [x.id, x.options.map((o) => o.label), x.allowOther, !!x.multi])).toEqual([
      ["name", [], true, false],
      ["age", [], true, false],
      ["sure", ["Yes", "No"], false, false],
      ["pick", ["Red"], false, false],
      ["many", ["A b", "C"], false, true],
    ]);
    expect(q.reply({ choice: "ok", answers: { name: "N", age: "7", sure: "No", pick: "Red", many: "A b, C" } })).toEqual({
      action: "accept",
      content: { name: "N", age: 7, sure: false, pick: "#f00", many: ["a_b", "c"] },
    });
    expect(q.reply({ choice: "ok", answers: { age: "many" } })).toEqual({ action: "cancel" });
    expect(q.reply({ choice: "deny" })).toEqual({ action: "decline" });
    const plain = dialog({ message: "m", requestedSchema: { type: "object", properties: {} } });
    expect([plain.reply({ choice: "ok" }), plain.reply({ choice: "deny" })]).toEqual([
      { action: "accept", content: {} },
      { action: "decline" },
    ]);
  });
  test("buttons of a service: what lasts is no plain yes, and words that do not fit are a question", () => {
    const f = (properties: any) => dialog({ message: "m", requestedSchema: { type: "object", properties } }),
      one = (values: string[], names: string[]) => f({ c: { type: "string", enum: values, enumNames: names } });
    expect(
      one(["ALLOW_ALL", "ALLOW", "DENY"], ["Always allow, for everybody", "Allow once", "No"]).card.choices.map((c) => [c.id, c.kind]),
    ).toEqual([
      ["v1", "allow"],
      ["v0", "always"],
      ["deny", "deny"],
    ]);
    expect(one(["ALLOW", "DENY"], ["Allow for this session", "No"]).card.choices[0].kind).toBe("always");
    const swapped = one(["ALLOW", "DENY"], ["Don't allow", "Allow"]);
    expect(swapped.card.type).toBe("question");
    // Several at once, with commas in the names.
    const q = f({ who: { type: "array", items: { enum: ["1", "2", "3"], enumNames: ["Doe, Jane", "Roe", "Jane"] } } }),
      to = (who: string) => q.reply({ choice: "ok", answers: { who } });
    expect(to("Doe, Jane, Roe")).toEqual({ action: "accept", content: { who: ["1", "2"] } });
    expect(to("Jane, Doe, Jane")).toEqual({ action: "accept", content: { who: ["3", "1"] } });
    expect(to("Somebody")).toEqual({ action: "cancel" });
    const unclear = f({ who: { type: "array", items: { enum: ["1", "2", "3"], enumNames: ["A", "B", "A, B"] } } });
    expect(unclear.reply({ choice: "ok", answers: { who: "A, B" } })).toEqual({ action: "cancel" });
  });
  test("differences are complete, also where lines cannot show them", () => {
    const rows = Array.from({ length: 900 }, (_, i) => `row ${i} ${"y".repeat(700)}`).join("\n");
    expect(cardDiff("a.tex", null, rows + "\n")).toMatchObject({ add: 900, del: 0 });
    expect(cardDiff("a.tex", null, rows).diff).toContain("+row 899 " + "y".repeat(700));
    expect(cardDiff("a.tex", "", null).diff).toBe("⋯ Removes an empty file");
    expect(cardDiff("a.tex", "a\r\nb\n", "a\nb\n").diff).toContain("-a⟨U+000D⟩\n+a");
    expect(cardDiff("a\u202e.tex", "x", "y").path).toBe("a⟨U+202E⟩.tex");
  });
  test("answers: files go aside, text stays", () => {
    const saved: [string, number][] = [],
      save = (n: string, b: Uint8Array) => (saved.push([n, b.length]), "/x/" + n),
      b64 = Buffer.from("q".repeat(2000)).toString("base64");
    const r = tidy(
      {
        content: [
          { type: "text", text: JSON.stringify({ name: "a.bin", data: b64, note: "short" }) },
          { type: "image", data: "aGk=", mimeType: "image/png" },
          { type: "resource", resource: { uri: "https://x/y/z.pdf", blob: b64 } },
          { type: "resource_link", uri: "https://x", name: "X" },
        ],
      },
      save,
    );
    expect(saved).toEqual([
      ["a.bin", 2000],
      ["z.pdf", 2000],
    ]);
    expect(JSON.parse(r[0].text!)).toEqual({ name: "a.bin", data: "saved as /x/a.bin", note: "short" });
    expect(r.map((x) => x.type)).toEqual(["text", "image", "text", "text"]);
    expect(tidy({ structuredContent: { a: 1 } }, save)[0].text).toContain('"a": 1');
    const prose = "word ".repeat(1000);
    expect(tidy({ content: [{ type: "text", text: JSON.stringify({ t: prose }) }] }, save)[0].text).toContain(prose);
  });
});
describe("a service that goes silent", () => {
  const enc = new TextEncoder(),
    /** Begins an answer, says `more` now and then, and never ends it. */
    stall = (type: string, first: string, more?: string) => {
      let t: Timer;
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.encode(first));
            if (more) t = setInterval(() => c.enqueue(enc.encode(more)), 40);
          },
          cancel: () => clearInterval(t),
        }),
        { headers: { "content-type": type } },
      );
    },
    client = (raw: (m: any) => Response | undefined) => {
      const s = anyService({ tools: () => [T("look", {}, { readOnlyHint: true }), T("change")], raw: (_r, m) => raw(m) });
      return {
        s,
        c: new McpClient({
          url: async () => s.url,
          headers: async () => ({}),
          refused: async () => false,
          times: { quiet: 250, tool: 700, rest: 500 },
        }),
      };
    };
  test("is given up, in every kind of answer; a change is then not known to be done", async () => {
    await Promise.all(
      [
        ["text/event-stream", ": here\n\n", undefined],
        ["application/json", '{"jsonrpc":"2.0",', undefined],
        ["text/event-stream", ": here\n\n", ": still here\n\n"], // lively, and never done
      ].map(async ([type, first, more]) => {
        const { s, c } = client((m) => (m?.method === "tools/call" ? stall(type!, first!, more) : undefined)),
          t = performance.now(),
          e = await c.run(T("change"), {}).catch((e) => e);
        expect(e).toBeInstanceOf(Unsure);
        await expect(c.run(T("look"), {}, { safe: true })).rejects.toThrow("stopped in the middle");
        expect(performance.now() - t).toBeLessThan(3000);
        s.stop();
      }),
    );
  });
  test("does not hold up whoever comes later", async () => {
    let silent = true;
    const { s, c } = client((m) => (silent && m?.method === "tools/list" ? stall("application/json", "{") : undefined));
    const both = await Promise.allSettled([c.tools(), c.tools()]);
    expect(both.map((x) => x.status)).toEqual(["rejected", "rejected"]);
    silent = false;
    expect((await c.tools()).map((t) => t.name)).toEqual(["look", "change"]);
    s.stop();
    const desk = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => stall("application/json", '{"access_token":') });
    await expect(json(`http://127.0.0.1:${desk.port}/token`, { timeout: 200 })).rejects.toThrow("stopped in the middle");
    desk.stop(true);
  });
  test("a change is not sent twice because of a redirect, or because a refusal mentions a session", async () => {
    let n = 0;
    const s = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(q) {
        n++;
        return new URL(q.url).pathname === "/a" ? new Response("", { status: 303, headers: { location: "/b" } }) : Response.json({});
      },
    });
    await expect(json(`http://127.0.0.1:${s.port}/a`, { method: "POST", body: "x" })).rejects.toThrow("another page");
    expect(n).toBe(1);
    expect((await json(`http://127.0.0.1:${s.port}/a`)).status).toBe(200);
    s.stop(true);
    let calls = 0;
    const old = anyService({
        tools: () => [],
        raw(_r, m) {
          if (m?.method === "server/discover") return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "?" } });
          if (m?.method === "initialize")
            return Response.json(
              { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-11-25", capabilities: {} } },
              { headers: { "mcp-session-id": "s1" } },
            );
          if (m?.method !== "tools/call") return new Response(null, { status: 202 });
          calls++;
          return Response.json({ jsonrpc: "2.0", id: m.id, error: { code: -1, message: "The training session is full" } }, { status: 400 });
        },
      }),
      c = new McpClient({ url: async () => old.url, headers: async () => ({}), refused: async () => false });
    await expect(c.run(T("change"), {})).rejects.toThrow("training session is full");
    expect(calls).toBe(1);
    old.stop();
  });
});
describe("logins", () => {
  test("a renewed one is good although the keychain does not take it, and is stored later", async () => {
    const vault = join(process.env.BATON_DATA!, "vault"),
      file = async () =>
        (await Bun.file(process.env.BATON_SECRETS!).text()).includes(Buffer.from('{"access":"renewed-1').toString("base64").slice(0, 20)),
      old = { access: "first-key-0" };
    await secrets.keep("r1", old);
    chmodSync(vault, 0o500);
    expect(await secrets.renewed("r1", old, { access: "renewed-1" })).toBe(true);
    expect(await secrets.secret<any>("r1")).toEqual({ access: "renewed-1" });
    expect(await file()).toBe(false);
    chmodSync(vault, 0o700);
    for (let i = 0; i < 60 && !(await file()); i++) await Bun.sleep(20);
    expect(await file()).toBe(true);
    // It takes the place of the one it was made from, and of no other.
    expect(await secrets.renewed("r1", old, { access: "renewed-2" })).toBe(false);
    expect(await secrets.secret<any>("r1")).toEqual({ access: "renewed-1" });
    expect(await secrets.keep("r1", { access: "x" }, () => false)).toBe(false);
    await secrets.forget("r1");
  });
  test("are blanked out wherever they appear, also in the words of an error", async () => {
    await secrets.keep("v1", {
      access: "abc+/def-12345",
      client: { id: "public-id-123", secret: "word-of-the-client" },
      url: "https://x.example/mcp?k=in-the-address",
    });
    for (const [s, t] of [
      ["Key abc+/def-12345 is bad", "Key ⟨key⟩ is bad"],
      ["?k=abc%2B%2Fdef-12345&", "?k=⟨key⟩&"],
      ["in-the-address, word-of-the-client, public-id-123", "⟨key⟩, ⟨key⟩, public-id-123"],
    ])
      expect(new Http(s).message).toBe(t);
    await secrets.forget("v1");
  });
  test("long ones are kept in pieces and come back whole; old pieces go", async () => {
    const file = async () => Object.keys(await Bun.file(process.env.BATON_SECRETS!).json());
    const long = { access: "x".repeat(9000), refresh: "é" };
    await secrets.keep("c1", long);
    expect((await file()).length).toBe(5);
    expect(
      Math.max(...Object.values((await Bun.file(process.env.BATON_SECRETS!).json()) as Record<string, string>).map((v) => v.length)),
    ).toBeLessThan(3100);
    expect(await secrets.secret<any>("c1")).toEqual(long);
    await Promise.all([secrets.keep("c1", { access: "a" }), secrets.keep("c2", { access: "b" }), secrets.keep("c1", { access: "c" })]);
    expect((await file()).sort()).toEqual(["c1", "c2"]);
    expect(await secrets.secret<any>("c1")).toEqual({ access: "c" });
    await secrets.forget("c1");
    expect(await secrets.secret("c1")).toBeNull();
    await expect(secrets.keep('x" -w y', {})).rejects.toThrow("Bad name");
  });
});
