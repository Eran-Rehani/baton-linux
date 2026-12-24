// Claude Code records (transcript JSONL and stream-json events share these shapes) → Items.
import type { Img, Item, Todo } from "./types.ts";
import { cutOut, describeTool, imgOf, makeDiff, patchDiff } from "./tools.ts";
import { clip, oneLine } from "./util.ts";

type Tool = Extract<Item, { k: "tool" }>;
const ts = (r: any) => (r.timestamp ? Date.parse(r.timestamp) : (r._ts ?? Date.now()));

/** Human text of a prompt: wrappers that Claude Code adds are removed or turned into notes. */
export function cleanPrompt(raw: string): { text: string; notes: { text: string; body?: string }[] } {
  const notes: { text: string; body?: string }[] = [];
  let s = raw;
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, "");
  s = s.replace(/<ide_(?:opened_file|selection)>[\s\S]*?<\/ide_(?:opened_file|selection)>/g, "");
  s = s.replace(/<task-notification>([\s\S]*?)<\/task-notification>/g, (_, b) => {
    notes.push({ text: "Background task: " + (b.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim() || "update"), body: b.trim() });
    return "";
  });
  s = s.replace(/<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/g, (_, b) => {
    const t = strip(b).trim();
    if (t) notes.push({ text: oneLine(t, 200), body: t.length > 200 || t.includes("\n") ? t : undefined });
    return "";
  });
  s = s
    .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, (_, b) => "! " + b.trim())
    .replace(/<bash-std(?:out|err)>([\s\S]*?)<\/bash-std(?:out|err)>/g, (_, b) => {
      if (b.trim()) notes.push({ text: "Shell output", body: strip(b) });
      return "";
    });
  const cmd = s.match(/<command-name>\s*([\s\S]*?)\s*<\/command-name>/);
  if (cmd) {
    const args = s.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() || "";
    s = `${cmd[1].startsWith("/") ? "" : "/"}${cmd[1]}${args ? " " + args : ""}`;
  }
  s = s.replace(/<pasted_content[^>]*>\n?|\n?<\/pasted_content[^>]*>/g, "").replace(/<\/?(?:user_query|user-prompt)>/g, "");
  return { text: s.trim(), notes };
}
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
export const stripAnsi = strip;

export class ClaudeParser {
  private tools = new Map<string, Tool>();
  private orphans = new Map<string, any>();
  private tasks = new Map<string, Todo>();
  private pendingTask = new Map<string, string>();
  /** Returns the items created or changed by one record. */
  push(r: any): Item[] {
    switch (r.type) {
      case "assistant":
        return r.isSidechain || r.parent_tool_use_id ? [] : this.assistant(r);
      case "user":
        return r.isSidechain || r.parent_tool_use_id ? [] : this.user(r);
      case "system":
        return this.system(r);
      case "attachment":
        return this.attachment(r);
      default:
        return [];
    }
  }
  private assistant(r: any): Item[] {
    const m = r.message || {},
      out: Item[] = [],
      at = ts(r);
    if (m.model === "<synthetic>" || r.isApiErrorMessage) {
      const t = (m.content || [])
        .map((b: any) => b.text || "")
        .join("\n")
        .trim();
      if (!t || /^No response requested/.test(t)) return [];
      return [{ k: "note", id: r.uuid || m.id, ts: at, level: "error", text: clip(t, 600) }];
    }
    (Array.isArray(m.content) ? m.content : []).forEach((b: any, i: number) => {
      const id = `${m.id}:${r.apiBlockIndex ?? i}`;
      if (b.type === "text") {
        if (b.text?.trim()) out.push({ k: "text", id, ts: at, text: b.text, model: m.model });
      } else if (b.type === "thinking") {
        if (b.thinking?.trim()) out.push({ k: "think", id, ts: at, text: b.thinking, ms: r.thinkingDurationMs });
      } else if (b.type === "tool_use" || b.type === "server_tool_use" || b.type === "mcp_tool_use") {
        const prev = this.tools.get(b.id),
          v = describeTool(b.name, b.input);
        const t: Tool = { k: "tool", id: b.id, ts: at, name: b.name, status: "run", ...v };
        if (prev && prev.status !== "run") {
          t.status = prev.status;
          t.out = prev.out;
          t.end = prev.end;
          t.files = prev.files;
          t.todos = prev.todos ?? v.todos;
        }
        this.tools.set(b.id, t);
        this.task(b, t);
        const o = this.orphans.get(b.id);
        if (o) {
          this.orphans.delete(b.id);
          this.result(o.b, o.r);
        }
        out.push(this.tools.get(b.id)!);
      }
    });
    return out;
  }
  private task(b: any, t: Tool) {
    const n = b.name;
    if (n === "TodoWrite") {
      this.tasks.clear();
      t.todos?.forEach((x, i) => this.tasks.set(String(i + 1), x));
      return;
    }
    if (n === "TaskCreate") {
      this.pendingTask.set(b.id, String(b.input?.subject || b.input?.description || ""));
      return;
    }
    if (n === "TaskUpdate") {
      const id = String(b.input?.taskId ?? ""),
        x = this.tasks.get(id),
        st = b.input?.status;
      if (st === "deleted") this.tasks.delete(id);
      else if (x) this.tasks.set(id, { text: b.input?.subject || x.text, status: st || x.status });
      t.todos = [...this.tasks.values()];
      if (x) t.title = `${x.text}${st ? " → " + String(st).replace("_", " ") : ""}`;
    }
  }
  private result(b: any, r: any): Item | null {
    const t = this.tools.get(b.tool_use_id);
    if (!t) {
      this.orphans.set(b.tool_use_id, { b, r });
      return null;
    }
    const x = r.toolUseResult ?? r.tool_use_result,
      images: Img[] = [];
    let text =
      typeof b.content === "string"
        ? b.content
        : (Array.isArray(b.content) ? b.content : [])
            .map((c: any) => {
              if (c.type === "image" && c.source?.data) {
                images.push(imgOf(c.source.media_type, c.source.data));
                return "";
              }
              return c.type === "text" ? c.text : c.type === "tool_reference" ? c.tool_name : "";
            })
            .filter(Boolean)
            .join("\n");
    text = strip(text)
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
      .trim();
    const denied =
      /^(The user doesn't want to|User rejected|Permission to use|Claude requested permissions)/.test(text) ||
      r.permissionDecision?.decision === "reject";
    const n: Tool = { ...t, status: denied ? "denied" : b.is_error ? "err" : "ok", end: ts(r), images: images.length ? images : undefined };
    n.ms = Math.max(0, n.end! - n.ts);
    if (x && typeof x === "object") {
      const path = x.filePath || x.file?.filePath;
      if (Array.isArray(x.structuredPatch) && x.structuredPatch.length) n.files = [patchDiff(path, x.structuredPatch)];
      else if (t.kind === "write" && typeof x.content === "string") n.files = [makeDiff(path, x.originalFile || "", x.content)];
      if (typeof x.agentId === "string") n.agent = x.agentId;
    }
    if (t.name === "TaskCreate" && this.pendingTask.has(t.id)) {
      const id = String((x as any)?.task?.id ?? text.match(/#(\d+)/)?.[1] ?? this.tasks.size + 1);
      this.tasks.set(id, { text: this.pendingTask.get(t.id)!, status: "pending" });
      this.pendingTask.delete(t.id);
      n.todos = [...this.tasks.values()];
    }
    if (!(n.files && !b.is_error && !denied) && t.kind !== "todo") Object.assign(n, cutOut(text));
    this.tools.set(t.id, n);
    return n;
  }
  private user(r: any): Item[] {
    const out: Item[] = [],
      c = r.message?.content,
      at = ts(r);
    if (Array.isArray(c))
      for (const b of c)
        if (b.type === "tool_result") {
          const t = this.result(b, r);
          if (t) out.push(t);
        }
    if (r.isCompactSummary)
      return [
        {
          k: "note",
          id: r.uuid,
          ts: at,
          level: "info",
          text: "Earlier conversation summarized",
          body: typeof c === "string" ? c : (c || []).map((b: any) => b.text || "").join("\n"),
        },
      ];
    if (r.isMeta || r.isVisibleInTranscriptOnly) return out;
    const raw =
      typeof c === "string"
        ? c
        : (c || [])
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("\n\n");
    const images = Array.isArray(c)
      ? c.filter((b: any) => b.type === "image" && b.source?.data).map((b: any) => imgOf(b.source.media_type, b.source.data))
      : [];
    if (!raw.trim() && !images.length) return out;
    if (/^\[Request interrupted by user/.test(raw.trim()))
      return [...out, { k: "note", id: r.uuid, ts: at, level: "warn", text: "Interrupted" }];
    const { text, notes } = cleanPrompt(raw),
      kind = r.origin?.kind;
    notes.forEach((n, i) => out.push({ k: "note", id: `${r.uuid}:n${i}`, ts: at, level: "info", ...n }));
    if (text || images.length) {
      if (kind && !["human", "sdk"].includes(kind))
        out.push({
          k: "note",
          id: r.uuid,
          ts: at,
          level: "info",
          text:
            kind === "peer" ? "Message from another agent" : kind === "task-notification" ? "Background task update" : `Message (${kind})`,
          body: text,
        });
      else out.push({ k: "user", id: r.uuid, ts: at, text, images: images.length ? images : undefined });
    }
    return out;
  }
  private attachment(r: any): Item[] {
    const a = r.attachment || {};
    if (a.type !== "queued_command" || r.isSidechain) return [];
    const raw =
      typeof a.prompt === "string"
        ? a.prompt
        : (a.prompt || [])
            .filter((b: any) => b.type === "text")
            .map((b: any) => b.text)
            .join("\n");
    const { text, notes } = cleanPrompt(raw || ""),
      at = ts(r),
      human = !a.origin || a.origin.kind === "human";
    const out: Item[] = notes.map((n, i) => ({ k: "note", id: `${r.uuid}:n${i}`, ts: at, level: "info", ...n }) as Item);
    if (text)
      out.push(
        human && a.commandMode !== "task-notification"
          ? { k: "user", id: a.source_uuid || r.uuid, ts: at, text }
          : { k: "note", id: r.uuid, ts: at, level: "info", text: "Background update", body: text },
      );
    return out;
  }
  private system(r: any): Item[] {
    const at = ts(r),
      id = r.uuid || `sys-${at}`;
    switch (r.subtype) {
      case "compact_boundary":
        return [
          {
            k: "note",
            id,
            ts: at,
            level: "info",
            text:
              "Context compacted" +
              (r.compactMetadata?.preTokens ? ` · ${Math.round(r.compactMetadata.preTokens / 1000)}k tokens before` : ""),
          },
        ];
      case "api_error":
        return [
          {
            k: "note",
            id,
            ts: at,
            level: "warn",
            text: "Provider error, retrying" + (r.retryAttempt ? ` (${r.retryAttempt}/${r.maxRetries})` : ""),
            body: r.error ? clip(JSON.stringify(r.error?.error ?? r.error), 1200) : undefined,
          },
        ];
      case "away_summary":
        return r.content ? [{ k: "note", id, ts: at, level: "info", text: "Recap", body: String(r.content) }] : [];
      case "local_command": {
        const { text, notes } = cleanPrompt(String(r.content || ""));
        return [
          ...(text ? [{ k: "user", id, ts: at, text } as Item] : []),
          ...notes.map((n, i) => ({ k: "note", id: `${id}:n${i}`, ts: at, level: "info", ...n }) as Item),
        ];
      }
      case "informational":
        return r.content && !r.isMeta
          ? [
              {
                k: "note",
                id,
                ts: at,
                level: r.level === "warning" ? "warn" : r.level === "error" ? "error" : "info",
                text: oneLine(strip(String(r.content)), 300),
              },
            ]
          : [];
      default:
        return [];
    }
  }
}
