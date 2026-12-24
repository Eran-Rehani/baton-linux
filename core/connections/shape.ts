// How tools, requests and answers of connected accounts look: short for the agent, complete for the owner. Pure functions.
import { makeDiff } from "../tools.ts";
import type { Choice, DiffFile, Pending, Question } from "../types.ts";
import { clip, oneLine } from "../util.ts";
import type { Content, Form, Reply, Result, Tool } from "./mcp.ts";

export const looks = (t: Tool) => t.annotations?.readOnlyHint === true;
const words = (s: string) =>
  s
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim();
/** "send_message" → "Send message" */
export const human = (s: string) => {
  const w = words(s).toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
};
export const titleOf = (t: Tool) => honest(oneLine(String(t.title || t.annotations?.title || human(t.name)), 80));

// ---------------------------------------------------------------- for the agent
/** One line per tool: enough to use most of them. The full description comes when asked for. */
export function signature(t: Tool): string {
  const p = t.inputSchema?.properties || {},
    need = new Set<string>(t.inputSchema?.required || []),
    args = Object.keys(p)
      .sort((a, b) => Number(need.has(b)) - Number(need.has(a)))
      .map((k) => (need.has(k) ? k : k + "?"));
  const say = oneLine(String(t.description || "").split(/\n\s*\n|(?<=[A-Za-z\d)]{3}\.)\s+(?=[A-Z])/)[0] || "", 150);
  return `${t.name}(${args.join(", ")})${say ? ` · ${say}` : ""}`;
}
/** Everything about one tool. */
export const manual = (t: Tool) =>
  `${t.name}\n${clip(String(t.description || ""), 6000)}\nParameters (JSON Schema):\n${clip(JSON.stringify(t.inputSchema), 40_000)}`;
const KINDS: Record<string, (v: unknown) => boolean> = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number",
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === "boolean",
  array: Array.isArray,
  object: (v) => !!v && typeof v === "object" && !Array.isArray(v),
};
/** What is plainly wrong with the arguments, so that nobody is asked about a request that cannot work. */
export function problem(t: Tool, args: any): string | null {
  const s = t.inputSchema || {},
    p = s.properties || {};
  const missing = (s.required || []).filter((k: string) => args[k] === undefined);
  if (missing.length) return `Missing: ${missing.join(", ")}`;
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(p, k)) {
      if (s.additionalProperties === false || (Object.keys(p).length && s.additionalProperties === undefined))
        return `Unknown parameter: ${k}`;
      continue;
    }
    const kind = p[k]?.type,
      list = (Array.isArray(kind) ? kind : kind ? [kind] : []).filter((x: string) => KINDS[x]);
    if (v !== null && list.length && !list.some((x: string) => KINDS[x](v))) return `${k} has to be of type ${list.join(" or ")}`;
  }
  return null;
}

// ---------------------------------------------------------------- for the owner
/** Characters that make a text look different from what it is are shown as what they are. */
export const honest = (s: string) => s.replace(ODD, mark);
const mark = (c: string) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`,
  // Control characters; what turns the direction of a text around; what has no width or looks empty; and the "tags", a whole invisible
  // alphabet. The marks that Hebrew, Arabic, Persian and emoji need (200C to 200F, FE0F) are left alone.
  ODD =
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff0-\ufffb]|[\u{1d173}-\u{1d17a}\u{e0000}-\u{e0fff}]/gu;
/** A name or an address that a service gives for the account. It ends up in cards and in what agents are told, so it is only a name. */
export const plainName = (s: unknown) =>
  oneLine(
    String(s ?? "")
      .replace(ODD, "")
      .replace(/[^\p{L}\p{M}\p{N} @._+'-]+/gu, " "),
    80,
  );
/** Encoded data through and through. A text that only begins like one is a text, and is shown. */
const isData = (s: string) => s.length > 1200 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(s);
const size = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} kB`);
const show = (v: unknown): string =>
  typeof v === "string"
    ? isData(v)
      ? `⟨data, ${size(v.length * 0.75)}⟩`
      : v
    : Array.isArray(v) && v.every((x) => typeof x !== "object")
      ? v.map(show).join(", ")
      : v && typeof v === "object"
        ? JSON.stringify(v, (_k, x) => (typeof x === "string" && isData(x) ? show(x) : x), 1)
        : String(v);
const FIRST = ["to", "cc", "bcc", "subject", "title", "summary", "name", "owner", "repo", "path", "body"];
/** Every argument of a request, named and complete. Nothing is left out or shortened: this is what the owner decides about. */
export function fields(args: any): [string, string][] {
  const at = (k: string) => FIRST.indexOf(k) + 1 || 99;
  return (
    Object.entries(args || {})
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => at(a) - at(b))
      // Something empty can mean that what was there goes, so it is shown too.
      .map(([k, v]) => [
        honest(clip(human(k), 80)),
        v === "" || v === null || (Array.isArray(v) && !v.length) ? "(empty)" : honest(show(v)),
      ])
  );
}
/** What a request is about, in a few words, for lists. */
export const about = (args: any): string => {
  for (const k of ["subject", "query", "q", "text", "title", "summary", "name", "path", "to", "message"]) {
    const v = args?.[k];
    if (typeof v === "string" && v.trim()) return oneLine(honest(v), 90);
  }
  return "";
};
/** The differences of one text, all of them. What lines cannot show is said in words. `null`: there is no such file. */
export function cardDiff(path: string, before: string | null, after: string | null): DiffFile {
  const d = makeDiff(honest(path), before ?? "", after ?? "", 1, true),
    say =
      !before && after === ""
        ? "A new, empty file"
        : !after && before === ""
          ? "Removes an empty file"
          : after === null
            ? "Removes the file"
            : "";
  // Lines end in one way or the other; where that is all that differs, it has to be seen.
  const diff = honest(d.diff).replace(/\r/g, mark);
  return {
    ...d,
    diff: [say && `⋯ ${say}`, d.add || d.del ? diff : say ? "" : "⋯ Only the end of the last line differs"].filter(Boolean).join("\n"),
  };
}
/** How much one card holds. More than this nobody reads, and it would be sent to every window with each change of the session. */
export const CARD = 300_000;
export const weight = (p: Partial<Pick<Pending, "fields" | "files">>) =>
  (p.fields || []).reduce((n, [k, v]) => n + k.length + v.length, 0) +
  (p.files || []).reduce((n, f) => n + f.path.length + f.diff.length, 0);

const GRAVE =
    /send|reply|forward|share|trash|delete|remove|merge|request_access|spam|respond|transfer|publish|release|invite|membership|cancel|approve|trigger|dispatch|run_|sensitive|^(update|copy)_file$|file_revision/i,
  TARGET = ["spreadsheetId", "documentId", "presentationId", "fileId", "taskId", "page_id", "pageId"];
export interface Lasting {
  key: string;
  label: string;
  hint: string;
}
/**
 * What a "yes for the whole session" may cover: one tool, for one file or one repository, or one that others do not notice. Sending,
 * sharing and deleting are asked about every time. The key says all that the yes was about, so nothing else fits it.
 */
export function lasting(t: Tool, args: any): Lasting | null {
  const known = t.inputSchema?.properties || {},
    given = Object.keys(args || {}).filter((k) => args[k] != null),
    // Some tools do several things, and an argument says which.
    how = given.filter((k) => /^(method|action|operation|op|command|verb|mode|event|state)$/i.test(k)).sort();
  if ([t.name, ...how.map((k) => show(args[k]))].some((x) => GRAVE.test(x))) return null;
  // An identifier that is valid everywhere can lead out of what the button names.
  if (given.some((k) => /node_?ids?$/i.test(k))) return null;
  // A parameter counts only if the tool knows it. Otherwise an agent could name an allowed file next to what it really does.
  const at = (k: string) => (Object.hasOwn(known, k) && typeof args?.[k] === "string" ? (args[k] as string) : ""),
    what = JSON.stringify([t.name, ...how.map((k) => [k, args[k]])]),
    does = [titleOf(t), ...how.map((k) => honest(oneLine(show(args[k]), 40)))].join(", "),
    files = TARGET.filter(at);
  if (files.length)
    return {
      key: `${what} ${JSON.stringify(files.map((k) => [k, at(k)]))}`,
      label: files.length > 1 ? "Always for these files" : "Always for this file",
      hint: `${does}. In this session, and nothing else.`,
    };
  if (at("owner") && at("repo"))
    return {
      key: `${what} ${JSON.stringify([at("owner"), at("repo")])}`,
      label: "Always for this repository",
      hint: `${does}, in ${honest(`${at("owner")}/${at("repo")}`)}. In this session, and nothing else.`,
    };
  if (t.annotations?.destructiveHint === false && t.annotations.openWorldHint === false)
    return { key: what, label: "Always in this session", hint: does };
  return null;
}

/** A question of the service, as one of Baton's cards, and the way back. */
export interface Dialog {
  card: Pick<Pending, "type" | "choices" | "questions">;
  reply(a: { choice: string; answers?: Record<string, string> }): Reply;
}
const optionsOf = (s: any): { value: string; label: string }[] | null =>
  Array.isArray(s?.enum)
    ? s.enum.map((v: any, i: number) => ({ value: String(v), label: String(s.enumNames?.[i] ?? human(String(v))) }))
    : Array.isArray(s?.oneOf ?? s?.anyOf) && (s.oneOf ?? s.anyOf).every((x: any) => "const" in x)
      ? (s.oneOf ?? s.anyOf).map((x: any) => ({ value: String(x.const), label: String(x.title ?? x.const) }))
      : null;
export function dialog(f: Form): Dialog {
  const props = Object.entries(f.requestedSchema?.properties || {}) as [string, any][],
    NO = /deny|reject|decline|cancel|^no$|don.?t/i,
    YES = /allow|approve|accept|confirm|^yes$|^ok$/i;
  if (!props.length)
    return {
      card: {
        type: "permission",
        choices: [
          { id: "ok", label: "Allow", kind: "allow" },
          { id: "deny", label: "Deny", kind: "deny" },
        ],
      },
      reply: (a) => (a.choice === "ok" ? { action: "accept", content: {} } : { action: "decline" }),
    };
  const [name, only] = props[0],
    o = props.length === 1 ? optionsOf(only) : null,
    lasts = (x: { value: string; label: string }) => /always|session|forever|permanent|every|\ball\b|_all\b/i.test(`${x.value} ${x.label}`),
    // The words on a button and what it sends have to agree. If they do not, it is a question like any other, and nothing is a plain yes.
    clear = o?.every((x) => !YES.test(x.value) || NO.test(x.value) || !NO.test(x.label));
  if (o && clear && o.some((x) => NO.test(x.value)) && o.some((x) => YES.test(x.value) && !NO.test(x.value))) {
    // The service's own buttons. A lasting yes is given on the Mac only, like every lasting rule.
    const no = o.findIndex((x) => NO.test(x.value)),
      choices: Choice[] = o
        .map((x, i) => ({
          id: i === no ? "deny" : `v${i}`,
          label: honest(oneLine(x.label, 200)),
          kind: (i === no ? "deny" : lasts(x) || NO.test(x.value) || !YES.test(x.value) ? "always" : "allow") as Choice["kind"],
        }))
        .sort((a, b) => ["allow", "always", "deny"].indexOf(a.kind) - ["allow", "always", "deny"].indexOf(b.kind));
    return {
      card: { type: "permission", choices },
      reply(a) {
        const i = a.choice === "deny" ? no : /^v\d+$/.test(a.choice) ? +a.choice.slice(1) : -1;
        return o[i] ? { action: "accept", content: { [name]: o[i].value } } : { action: "cancel" };
      },
    };
  }
  const questions: Question[] = props.map(([k, s]) => {
    const many = s.type === "array",
      l = many ? optionsOf(s.items) : optionsOf(s);
    return {
      id: k,
      header: s.title ? honest(oneLine(String(s.title), 60)) : undefined,
      question: honest(oneLine(String(s.description || s.title || human(k)), 400)),
      multi: many,
      allowOther: !l && s.type !== "boolean",
      options: s.type === "boolean" ? [{ label: "Yes" }, { label: "No" }] : (l || []).map((x) => ({ label: honest(x.label) })),
    };
  });
  return {
    card: { type: "question", questions, choices: [{ id: "deny", label: "Skip", kind: "deny" }] },
    reply(a) {
      if (a.choice !== "ok") return { action: "decline" };
      const content: Record<string, unknown> = {};
      for (const [k, s] of props) {
        const v = (a.answers?.[k] ?? "").trim(),
          l = optionsOf(s.type === "array" ? s.items : s),
          pick = (x: string) => l?.find((y) => honest(y.label) === x)?.value;
        if (!v) continue;
        if (s.type === "boolean") content[k] = v === "Yes";
        else if (s.type === "array") {
          const l = apart(v, optionsOf(s.items) || []);
          if (!l) return { action: "cancel" };
          content[k] = l;
        } else if (s.type === "number" || s.type === "integer") {
          if (!Number.isFinite(+v)) return { action: "cancel" };
          content[k] = +v;
        } else content[k] = l ? (pick(v) ?? v) : v;
      }
      return { action: "accept", content };
    },
  };
}

/** The chosen options out of "One, Two". A label can contain a comma itself; if the answer can be read in two ways, it is not read. */
function apart(v: string, l: { value: string; label: string }[]): string[] | null {
  const ways: string[][] = [],
    go = (rest: string, got: string[]) => {
      if (ways.length > 1 || got.length > l.length) return;
      for (const x of l) {
        const s = honest(x.label);
        if (got.includes(x.value) || !s) continue;
        if (rest === s) ways.push([...got, x.value]);
        else if (rest.startsWith(s + ", ")) go(rest.slice(s.length + 2), [...got, x.value]);
      }
    };
  go(v, []);
  return ways.length === 1 ? ways[0] : null;
}

// ---------------------------------------------------------------- answers
const TEXT = 100_000,
  PICTURES = 8;
/** Larger pieces go into files; `save` gives back where. The agent gets text, some pictures, and paths. */
export function tidy(r: Result, save: (name: string, bytes: Uint8Array) => string): Content[] {
  const out: Content[] = [],
    list = r.content?.length
      ? r.content
      : r.structuredContent !== undefined
        ? [{ type: "text", text: JSON.stringify(r.structuredContent, null, 1) }]
        : [];
  let pictures = 0;
  const b64 = (s: string) => Buffer.from(s, /[-_]/.test(s) ? "base64url" : "base64");
  const text = (s: string) => {
    s = unpack(s, (name, data) => save(name, b64(data)));
    if (s.length > TEXT) {
      const f = save("answer.txt", Buffer.from(s));
      s = `${s.slice(0, TEXT)}\n\n[Shortened: ${s.length} characters. The whole answer is in ${f}]`;
    }
    out.push({ type: "text", text: s });
  };
  for (const c of list) {
    if (c.type === "text") text(String(c.text ?? ""));
    else if (c.type === "image" && c.data) {
      if (++pictures <= PICTURES && c.data.length < 6_000_000)
        out.push({ type: "image", data: c.data, mimeType: c.mimeType || "image/png" });
      else text(`[Picture saved as ${save(`picture.${(c.mimeType || "image/png").split("/")[1]}`, b64(c.data))}]`);
    } else if (c.type === "audio" && c.data)
      text(`[Sound saved as ${save(`sound.${(c.mimeType || "audio/wav").split("/")[1]}`, b64(c.data))}]`);
    else if (c.type === "resource" && c.resource?.blob)
      text(`[${c.resource.uri || "File"} saved as ${save(c.resource.uri?.split("/").pop() || "file", b64(c.resource.blob))}]`);
    else if (c.type === "resource") text(`${c.resource?.uri || ""}\n${c.resource?.text || ""}`);
    else if (c.type === "resource_link") text(`${c.name || ""} ${c.uri || ""}`.trim());
  }
  return out;
}
/** A file that a service has put into its JSON as Base64 is taken out and saved, so that the agent does not have to read it as text. */
function unpack(s: string, save: (name: string, data: string) => string): string {
  if (s.length < 1500 || !/^\s*[{[]/.test(s)) return s;
  let j: any;
  try {
    j = JSON.parse(s);
  } catch {
    return s;
  }
  let hit = false;
  const walk = (o: any): any => {
    if (Array.isArray(o)) return o.map(walk);
    if (!o || typeof o !== "object") return o;
    return Object.fromEntries(
      Object.entries(o).map(([k, v]) => {
        if (typeof v !== "string" || !isData(v) || v.length % 4 === 1) return [k, walk(v)];
        hit = true;
        return [k, `saved as ${save(String(o.title || o.name || o.filename || o.fileName || k), v)}`];
      }),
    );
  };
  const w = walk(j);
  return hit ? JSON.stringify(w, null, 1) : s;
}
