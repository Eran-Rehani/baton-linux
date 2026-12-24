// Provider-neutral description of tool calls: what the UI shows on one line, plus diffs and to-dos.
import { basename, join } from "node:path";
import type { DiffFile, Img, Todo, ToolKind } from "./types.ts";
import { DATA, clip, oneLine, own, tilde, within } from "./util.ts";

export const OUT_MAX = 14000;
export function cutOut(s: string): { out: string; outCut?: number } {
  if (s.length <= OUT_MAX) return { out: own(s) };
  return { out: own(s.slice(0, OUT_MAX * 0.65) + "\n⋯\n" + s.slice(-OUT_MAX * 0.35)), outCut: s.length };
}

/** Images live in memory only while a transcript is open; the UI fetches them by id. */
class Blobs {
  private m = new Map<string, { mime: string; data: string }>();
  private size = 0;
  put(mime: string, b64: string): string {
    const id = Bun.hash(b64).toString(36);
    if (!this.m.has(id)) {
      this.m.set(id, { mime, data: b64 });
      this.size += b64.length;
      while (this.size > 60_000_000 && this.m.size > 1) {
        const [k, v] = this.m.entries().next().value!;
        this.m.delete(k);
        this.size -= v.data.length;
      }
    }
    return id;
  }
  get(id: string) {
    return this.m.get(id);
  }
}
export const blobs = new Blobs();
/** Image files that belong to a conversation. Nothing else on disk is served as a picture. */
const shown = new Set<string>();
export const fileUrl = (path: string) => (shown.add(path), "/file?path=" + encodeURIComponent(path));
export const mayShow = (path: string) => shown.has(path) || within(path, join(DATA, "attachments"));
export const imgOf = (mime: string, b64: string, name?: string): Img => ({ mime, path: "/blob/" + blobs.put(mime, b64), name });

// ---------------------------------------------------------------- diffs
/** Unified diff of two texts (line LCS on the changed middle, 3 context lines). `whole`: nothing is cut, for what the owner decides about. */
export function makeDiff(path: string, a: string, b: string, startLine = 1, whole = false): DiffFile {
  const A = a === "" ? [] : a.replace(/\n$/, "").split("\n"),
    B = b === "" ? [] : b.replace(/\n$/, "").split("\n");
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let e = 0;
  while (e < A.length - s && e < B.length - s && A[A.length - 1 - e] === B[B.length - 1 - e]) e++;
  const x = A.slice(s, A.length - e),
    y = B.slice(s, B.length - e);
  let mid: string[];
  if (x.length * y.length > 4_000_000) mid = [...x.map((l) => "-" + l), ...y.map((l) => "+" + l)];
  else {
    const n = x.length,
      m = y.length,
      w = m + 1,
      t = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    mid = [];
    let i = 0,
      j = 0;
    while (i < n && j < m)
      if (x[i] === y[j]) {
        mid.push(" " + x[i]);
        i++;
        j++;
      } else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) mid.push("-" + x[i++]);
      else mid.push("+" + y[j++]);
    while (i < n) mid.push("-" + x[i++]);
    while (j < m) mid.push("+" + y[j++]);
  }
  const all = [
    ...A.slice(Math.max(0, s - 3), s).map((l) => " " + l),
    ...mid,
    ...A.slice(A.length - e, A.length - e + 3).map((l) => " " + l),
  ];
  const at = Math.max(0, s - 3) + startLine;
  const add = mid.filter((l) => l[0] === "+").length,
    del = mid.filter((l) => l[0] === "-").length;
  return {
    path,
    diff: all.length ? `@@ -${A.length ? at : 0} +${B.length ? at : 0} @@\n` + (whole ? all.join("\n") : capLines(all)) : "",
    add,
    del,
  };
}
const capLines = (l: string[], n = 600) =>
  own(
    (l.length > n ? [...l.slice(0, n), `⋯ ${l.length - n} more lines`] : l)
      .map((x) => (x.length > 600 ? x.slice(0, 600) + "…" : x))
      .join("\n"),
  );
export function patchDiff(path: string, hunks: any[]): DiffFile {
  let add = 0,
    del = 0;
  const out: string[] = [];
  for (const h of hunks || []) {
    out.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    for (const l of h.lines || []) {
      if (l[0] === "+") add++;
      else if (l[0] === "-") del++;
      out.push(l);
    }
  }
  return { path, diff: capLines(out), add, del };
}
export function countDiff(path: string, diff: string): DiffFile {
  // Headers end at the first hunk. After it, "--- x" is a removed line that begins with "-- ", not a header.
  const all = diff.replace(/\n$/, "").split("\n"),
    hunk = all.findIndex((l) => l.startsWith("@@")),
    header = /^(diff --git|index |--- |\+\+\+ |new file|deleted file|old mode|new mode|similarity|rename |Binary )/;
  const lines = all.filter((l, i) => (hunk >= 0 && i >= hunk) || !header.test(l));
  return { path, diff: capLines(lines), add: lines.filter((l) => l[0] === "+").length, del: lines.filter((l) => l[0] === "-").length };
}

// ---------------------------------------------------------------- tool names
const short = (p: any) => (typeof p === "string" ? tilde(p) : "");
export interface ToolView {
  kind: ToolKind;
  title: string;
  detail?: string;
  input?: string;
  files?: DiffFile[];
  todos?: Todo[];
}
export function describeTool(name: string, i: any = {}): ToolView {
  i = i && typeof i === "object" ? i : {};
  const n = name.toLowerCase().replace(/^functions\./, "");
  const file = i.file_path ?? i.filePath ?? i.path ?? i.notebook_path ?? i.absolute_path ?? i.AbsolutePath ?? i.TargetFile;
  if (["bash", "shell", "exec_command", "run_command", "run_shell_command", "local_shell", "compute", "powershell"].includes(n)) {
    const cmd = String(Array.isArray(i.command) ? i.command.join(" ") : (i.command ?? i.cmd ?? i.CommandLine ?? ""));
    return { kind: "shell", title: oneLine(i.description || cmd, 140), detail: i.description ? oneLine(cmd, 200) : undefined, input: cmd };
  }
  if (["edit", "multiedit", "notebookedit", "str_replace", "replace", "apply_patch", "patch"].includes(n)) {
    const p = String(file ?? "");
    let files: DiffFile[] | undefined;
    if (typeof i.old_string === "string" || typeof i.oldString === "string")
      files = [makeDiff(p, i.old_string ?? i.oldString ?? "", i.new_string ?? i.newString ?? "")];
    else if (Array.isArray(i.edits))
      files = [
        mergeDiffs(
          p,
          i.edits.map((e: any) => makeDiff(p, e.old_string ?? e.oldString ?? "", e.new_string ?? e.newString ?? "")),
        ),
      ];
    else if (typeof (i.patch ?? i.patchText ?? i.input) === "string") files = parsePatchText(i.patch ?? i.patchText ?? i.input);
    return { kind: "edit", title: files && files.length > 1 ? `${files.length} files` : short(p || files?.[0]?.path) || name, files };
  }
  if (["write", "write_file", "create_file"].includes(n))
    return {
      kind: "write",
      title: short(file),
      files: typeof i.content === "string" ? [makeDiff(String(file), "", i.content)] : undefined,
    };
  if (["read", "read_file", "view_file", "read_many_files"].includes(n))
    return { kind: "read", title: short(file) || oneLine(JSON.stringify(i), 80), detail: i.offset ? `from line ${i.offset}` : undefined };
  if (["grep", "search", "codesearch", "search_file_content", "grep_search"].includes(n))
    return { kind: "search", title: String(i.pattern ?? i.query ?? i.Query ?? ""), detail: short(i.path) || i.glob || i.include };
  if (["glob", "list", "ls", "find_by_name", "list_dir", "list_directory"].includes(n))
    return { kind: "search", title: String(i.pattern ?? short(i.path ?? i.DirectoryPath) ?? ""), detail: short(i.path) };
  if (["websearch", "web_search", "google_web_search", "search_web"].includes(n))
    return { kind: "web", title: String(i.query ?? i.search_query ?? "Web search") };
  if (["webfetch", "web_fetch", "fetch", "read_url_content"].includes(n))
    return { kind: "web", title: String(i.url ?? i.Url ?? ""), detail: i.prompt ? oneLine(i.prompt, 140) : undefined };
  if (["agent", "task", "subagent", "delegate"].includes(n))
    return {
      kind: "agent",
      title: String(i.description ?? i.title ?? "Subagent"),
      detail: String(i.subagent_type ?? i.agent ?? i.model ?? ""),
      input: i.prompt ? clip(String(i.prompt), 6000) : undefined,
    };
  if (["todowrite", "update_plan", "todo_write", "write_todos"].includes(n)) {
    const list = i.todos ?? i.plan ?? [];
    const todos: Todo[] = (Array.isArray(list) ? list : []).map((t: any) => ({
      text: String(t.content ?? t.step ?? t.text ?? t.description ?? ""),
      status: /prog/.test(t.status) ? "in_progress" : /compl|done/.test(t.status) ? "completed" : "pending",
    }));
    return { kind: "todo", title: `${todos.filter((t) => t.status === "completed").length} of ${todos.length} done`, todos };
  }
  if (n === "taskcreate") return { kind: "todo", title: String(i.subject ?? i.description ?? "New task") };
  if (n === "taskupdate")
    return { kind: "todo", title: `Task ${i.taskId ?? ""}${i.status ? " → " + String(i.status).replace("_", " ") : ""}` };
  if (n === "exitplanmode" || n === "exit_plan_mode")
    return { kind: "plan", title: "Plan ready", input: typeof i.plan === "string" ? i.plan : undefined };
  if (n === "askuserquestion" || n === "question")
    return { kind: "ask", title: oneLine((i.questions || []).map((q: any) => q.question).join(" · ") || "Question", 200) };
  if (n === "skill") return { kind: "other", title: String(i.skill ?? i.name ?? "skill"), detail: i.args };
  // Baton's own tools: what counts is the account and what is done there.
  const own = n.match(/(?:^|_)baton_+(use_connection|connections)$/);
  if (own) {
    const name = String(i.connection || "").replace(/-/g, " "),
      at = name.charAt(0).toUpperCase() + name.slice(1);
    if (own[1] === "connections") return { kind: "mcp", title: at ? `What ${at} offers` : "Connected accounts" };
    const a = i.arguments && typeof i.arguments === "object" ? i.arguments : {},
      what = [a.subject, a.query, a.text, a.title, a.summary, a.name, a.path, a.message].find((x) => typeof x === "string" && x.trim());
    if (!i.tool) return { kind: "mcp", title: at || "Connected account" };
    return {
      kind: "mcp",
      title: oneLine([String(i.tool || "").replace(/_/g, " "), what].filter(Boolean).join(": "), 140),
      detail: at,
      input: pretty(a),
    };
  }
  if (n.startsWith("mcp__")) {
    const [, server, ...t] = name.split("__");
    return { kind: "mcp", title: t.join("__").replace(/_/g, " "), detail: server.replace(/_/g, " "), input: pretty(i) };
  }
  const main = i.query ?? i.description ?? i.title ?? file ?? i.name ?? i.command;
  return { kind: "other", title: typeof main === "string" ? oneLine(main, 140) : "", input: pretty(i) };
}
const pretty = (i: any) => {
  const s = JSON.stringify(i, null, 1);
  return !s || s === "{}" ? undefined : clip(s, 4000);
};
export function mergeDiffs(path: string, d: DiffFile[]): DiffFile {
  return { path, diff: d.map((x) => x.diff).join("\n"), add: d.reduce((s, x) => s + x.add, 0), del: d.reduce((s, x) => s + x.del, 0) };
}
/** "*** Update File: x" envelopes used by apply_patch. */
export function parsePatchText(t: string): DiffFile[] {
  const out: DiffFile[] = [];
  let cur: string[] | null = null,
    path = "";
  const flush = () => {
    if (cur) out.push(countDiff(path, cur.join("\n")));
    cur = null;
  };
  for (const l of String(t).split("\n")) {
    const m = l.match(/^\*\*\* (Add|Update|Delete) File: (.+)$/);
    if (m) {
      flush();
      path = m[2].trim();
      cur = [];
      continue;
    }
    if (/^\*\*\* (Begin|End) Patch/.test(l)) continue;
    if (cur) cur.push(l);
  }
  flush();
  return out;
}
export const toolBase = (p: string) => basename(p);
