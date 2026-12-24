// Requests to the services. Only over HTTPS, never on to another address, and with limits: a service must not be able to send Baton
// somewhere else with a login in its hand, or to fill the memory.
import { now } from "../util.ts";
import { VERSION } from "../version.ts";
import { veil } from "./secrets.ts";

/** What went wrong, in words that may be shown: a login that the service has put into them is blanked out. */
export class Http extends Error {
  /** The request never left this Mac, so nothing can have happened. */ unsent = false;
  /** The service had its time. Asking again at once would only take as long again. */ late = false;
  constructor(
    message: string,
    public status = 0,
  ) {
    super(veil(message));
  }
}
const late = (text: string, status = 0) => Object.assign(new Http(text, status), { late: true });
const UNSENT = /refused|failedtoopensocket|enotfound|eai_again|econnrefused|unable to connect|dns|certificate/i;
const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])$/;
/** An address Baton may talk to: HTTPS, or a program on this Mac. */
export function address(u: string): URL {
  let x: URL;
  try {
    x = new URL(u);
  } catch {
    throw new Http("This is not a web address");
  }
  if (x.protocol !== "https:" && !(x.protocol === "http:" && LOCAL.test(x.hostname)))
    throw new Http("Only addresses with https:// can be connected");
  if (x.username || x.password) throw new Http("An address must not contain a login");
  x.hash = "";
  return x;
}
/** What a server on the internet names as its helpers must not be a program on this Mac. */
export function helper(u: unknown, of: string): string {
  const x = address(String(u || ""));
  if (x.protocol === "http:" && address(of).protocol === "https:") throw new Http("The service names an address on this Mac");
  return x.href;
}
export interface Ask {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Until the answer begins. */ timeout?: number;
}
/** What ends the connection of an answer, also in the middle of it. */
const lines = new WeakMap<Response, AbortController>();
/**
 * The answer, as soon as it begins. A redirect is followed once, and only inside the same address, so a login never travels elsewhere.
 * Whoever reads the answer sets the limits for the rest of it (see pieces).
 */
export async function request(url: string, o: Ask = {}): Promise<Response> {
  let u = address(url);
  for (let hop = 0; ; hop++) {
    const t = new AbortController(),
      timer = setTimeout(() => t.abort(), o.timeout ?? 30_000);
    let r: Response;
    try {
      r = await fetch(u.href, {
        method: o.method || (o.body == null ? "GET" : "POST"),
        headers: { "user-agent": `Baton/${VERSION}`, ...o.headers },
        body: o.body,
        redirect: "manual",
        signal: o.signal ? AbortSignal.any([o.signal, t.signal]) : t.signal,
      });
    } catch (e) {
      if (o.signal?.aborted) throw e;
      if (t.signal.aborted) throw late(`${u.hostname} did not answer`);
      const x = new Http(`No connection to ${u.hostname}`);
      x.unsent = UNSENT.test(`${(e as any)?.code} ${(e as Error)?.message}`);
      throw x;
    } finally {
      clearTimeout(timer);
    }
    lines.set(r, t);
    if (r.status < 300 || r.status > 399 || r.status === 304) return r;
    const next = new URL(r.headers.get("location") || "", u);
    hangUp(r);
    if (next.origin !== u.origin || hop) throw new Http(`${u.hostname} wants to send Baton to another address`);
    // 302 and 303 can mean "done, now look there". What was sent is not sent a second time.
    if (o.body != null && (r.status === 302 || r.status === 303)) throw new Http(`${u.hostname} answered with another page`, r.status);
    u = next;
  }
}
/** Ends an answer that nobody reads any further. */
export function hangUp(r: Response) {
  lines.get(r)?.abort();
  if (!r.body?.locked) r.body?.cancel().catch(() => {});
}
export interface Limits {
  /** So long may the service be silent. */ quiet: number;
  /** Then the answer has to be complete, however lively it is. Asked anew each time, because waiting for the owner does not count. */
  until: () => number;
}
/** An answer piece by piece. The time runs only while Baton waits for the service, not while it works on a piece. */
export async function* pieces(r: Response, o: Limits): AsyncGenerator<Uint8Array> {
  if (!r.body) return;
  const d = r.body.getReader();
  let whole = false;
  try {
    for (;;) {
      let t: Timer | undefined;
      const stop = new Promise<null>((ok) => (t = setTimeout(() => ok(null), Math.max(0, Math.min(o.quiet, o.until() - now()))))),
        x = await Promise.race([d.read(), stop]).finally(() => clearTimeout(t));
      if (!x) throw late("The service stopped in the middle of its answer", r.status);
      if (x.done) return void (whole = true);
      yield x.value;
    }
  } finally {
    if (!whole) {
      d.cancel().catch(() => {});
      hangUp(r);
    }
  }
}
/** Reads an answer up to a limit. */
export async function text(r: Response, max: number, o?: Limits): Promise<string> {
  const l: Uint8Array[] = [],
    end = now() + 30_000;
  let n = 0;
  for await (const c of pieces(r, o ?? { quiet: 30_000, until: () => end })) {
    if ((n += c.length) > max) throw new Http("The answer is too large", r.status);
    l.push(c);
  }
  return Buffer.concat(l).toString("utf8");
}
/** The time limit is for the whole of it. */
export async function json(url: string, o: Ask = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const time = o.timeout ?? 30_000,
    end = now() + time,
    r = await request(url, { ...o, headers: { accept: "application/json", ...o.headers } }),
    t = await text(r, 400_000, { quiet: time, until: () => end });
  try {
    return { status: r.status, body: JSON.parse(t), headers: r.headers };
  } catch {
    return { status: r.status, body: null, headers: r.headers };
  }
}
