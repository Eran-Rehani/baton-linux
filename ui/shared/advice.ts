// Which subscription to use next. Quota that expires unused is lost, so the one that resets first is recommended first: the week decides,
// then the 5-hour window. How much is left does not matter as long as there is some. Pure functions, shared by the core and the interface.
import type { Quota, QuotaWindow, Reserve } from "./types.ts";

export const POOL = "Claude/GPT";
/** Below this share a window counts as used up: the next request would run into the limit. */
const SPENT = 3;
const isWeek = (w: QuotaWindow) => w.span > 1000;

/** The windows that limit one model. Antigravity counts its Claude and GPT models apart from Gemini; Claude counts Fable twice. */
export function limits(q: Quota, model = ""): QuotaWindow[] {
  const apart = /claude|gpt/i.test(model) && q.windows.some((w) => w.scope === POOL);
  return q.windows.filter((w) => (w.scope === POOL ? apart : w.scope ? model.toLowerCase().includes(w.scope.toLowerCase()) : !apart));
}
/** The windows that are down to what the owner keeps for their own use, the last one to reset first. */
export const atReserve = (q: Quota, keep: Reserve | undefined, model = "") =>
  !keep
    ? []
    : limits(q, model)
        .map((w) => ({ w, keep: isWeek(w) ? keep.week : keep.five }))
        .filter((x) => x.keep > 0 && x.w.used != null && 100 - x.w.used <= x.keep)
        .sort((a, b) => (b.w.resetsAt ?? 0) - (a.w.resetsAt ?? 0));
/** When a model can be used again: the last reset of the windows that are used up. Null: none is, or nobody knows. */
export const usableAt = (q: Quota, model = ""): number | null =>
  limits(q, model)
    .filter((w) => w.used != null && 100 - w.used < SPENT)
    .reduce<number | null>((t, w) => (w.resetsAt == null ? t : Math.max(t ?? 0, w.resetsAt)), null);
export interface Outlook {
  /** "spent": at a limit until it resets. "kept": only the owner's reserve is left. "unknown": no reading, or nothing that is counted. */
  state: "ok" | "spent" | "kept" | "unknown";
  /** When the week and the 5-hour window end; null when unknown or not started. */
  week: number | null;
  five: number | null;
}
/** An old reading still tells when a window ends, and that it was used up: use never goes down before the reset. */
export function outlook(q: Quota, model = "", keep?: Reserve): Outlook {
  const l = limits(q, model),
    end = (week: boolean) => l.find((w) => isWeek(w) === week && w.resetsAt != null)?.resetsAt ?? null,
    spent = q.overage || l.some((w) => w.used != null && 100 - w.used < SPENT);
  return {
    state: !l.length ? "unknown" : spent ? "spent" : atReserve(q, keep, model).length ? "kept" : "ok",
    week: end(true),
    five: end(false),
  };
}
export interface Ranked extends Outlook {
  account: string;
  verdict: "ok" | "ask" | "deny";
}
const tier = (r: Ranked) =>
    r.verdict === "deny" ? 5 : r.state === "spent" ? 4 : r.state === "kept" ? 3 : r.verdict === "ask" ? 2 : r.state === "unknown" ? 1 : 0,
  /** Whole hours, so that two windows that end together count as equal. */
  sooner = (a: number | null, b: number | null) => (a === b ? 0 : Math.round((a ?? 1e15) / 3600e3) - Math.round((b ?? 1e15) / 3600e3));
/** For sorting: what can be used and expires first comes first. */
export const byExpiry = (a: Ranked, b: Ranked) => tier(a) - tier(b) || sooner(a.week, b.week) || sooner(a.five, b.five);

/** The window worth showing in one line: the week, unless the 5-hour window is about to stop the work. */
export function telling(l: QuotaWindow[]): QuotaWindow | undefined {
  const week = l.find(isWeek),
    five = l.find((w) => !isWeek(w));
  return five?.used != null && five.used >= 80 && five.used > (week?.used ?? 0) ? five : (week ?? five);
}
