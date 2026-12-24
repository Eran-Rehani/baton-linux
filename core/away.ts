// Decides when the phone rings. While the owner is at the Mac, the Mac shows notices itself and the phone stays quiet; a question that
// nobody answers there within a minute is sent on.
import { change, devices } from "./devices.ts";
import * as hub from "./hub.ts";
import { send, type PushMessage } from "./push.ts";
import { log, run } from "./util.ts";

const IDLE = 180; // seconds without mouse or keyboard after which the owner counts as away
const WAIT = Number(process.env.BATON_AWAY_WAIT) || 60_000;

/** Is somebody at the Mac? Asked only when there is something to tell. */
export async function atMac(): Promise<boolean> {
  if (process.env.BATON_AWAY) return process.env.BATON_AWAY === "0";
  const [lock, idle] = await Promise.all([
    run(["/usr/sbin/ioreg", "-n", "Root", "-d1"], { timeout: 3000 }),
    run(["/usr/sbin/ioreg", "-c", "IOHIDSystem", "-r", "-k", "HIDIdleTime", "-d", "1"], { timeout: 3000 }),
  ]);
  const secs = Number(idle.out.match(/"HIDIdleTime" = (\d+)/)?.[1] ?? 0) / 1e9;
  return !/"IOConsoleLocked" = Yes/.test(lock.out) && secs < IDLE;
}
let watching: (device: string) => boolean = () => false;
/** Told by the gateway: is Baton open in front of the owner on this phone? */
export const setWatching = (f: typeof watching) => {
  watching = f;
};
/** Rings the phones on which Baton is not open, and returns the others: a suspended phone looks open for a while. */
async function ring(m: (details: boolean) => PushMessage, only?: string[]): Promise<string[]> {
  const l = devices().filter((d) => d.push && (!only || only.includes(d.id))),
    skipped = l.filter((d) => watching(d.id)).map((d) => d.id);
  await Promise.all(
    l
      .filter((d) => !skipped.includes(d.id))
      .map(async (d) => {
        const r = await send(d.push!, m(d.details));
        if (r === "gone") change(d.id, { push: null });
      }),
  );
  return skipped;
}
const later = (f: () => Promise<unknown>) => setTimeout(() => f().catch((x) => log("away", x)), WAIT);
/** Is this notice still worth a ring? A request until it is answered, anything else until the session was looked at. */
const open = (e: { uid?: string; ask?: string }) => {
  if (!e.uid) return true;
  const s = hub.view(e.uid);
  return !!s && (e.ask ? s.pending.some((p) => p.id === e.ask) : s.unread || s.status === "error");
};
const ROUNDS = 60; // a question is followed for an hour
export function beginAway() {
  hub.setSomeoneThere(atMac);
  hub.onEvent((e) => {
    if (e.t !== "notify" || !devices().some((d) => d.push)) return;
    const say = (details: boolean): PushMessage => ({
      kind: e.kind,
      uid: e.uid,
      badge: hub.attention().length,
      title: e.kind === "job" ? `${e.sub}: job ${e.body}` : `${e.sub || "An agent"} ${e.kind === "needs" ? "needs you" : "is done"}`,
      body: !details ? "" : (e.kind === "job" ? [e.title] : [e.title, e.body]).filter(Boolean).join("\n").slice(0, 400),
    });
    const now_ = async () => {
      const skipped = await ring(say);
      if (skipped.length) later(async () => open(e) && !(e.uid && hub.viewing(e.uid)) && ring(say, skipped));
    };
    const look = async (round: number): Promise<unknown> => {
      if (round && !open(e)) return; // answered or read meanwhile
      if (!(await atMac()) || (round && !hub.viewing(e.uid))) return now_();
      if (e.kind === "needs" && round < ROUNDS) later(() => look(round + 1));
    };
    look(0).catch((x) => log("away", x));
  });
}
/** Lets the owner see that notices arrive. */
export async function test(id: string) {
  const d = devices().find((x) => x.id === id);
  if (!d?.push) throw new Error("This phone has not turned notifications on");
  const r = await send(d.push, { kind: "test", title: "Baton", body: "Notifications work.", badge: hub.attention().length });
  if (r === "gone") change(d.id, { push: null });
  if (r !== "sent")
    throw new Error(
      r === "gone" ? "The phone no longer accepts notifications. Turn them on again there." : "The push service did not accept it.",
    );
}
