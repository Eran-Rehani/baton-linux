// Paired phones: a short code shown on the Mac is exchanged once for a long secret. Only a hash of the secret is stored.
import { db } from "./db.ts";
import type { Subscription } from "./push.ts";
import { now, rid } from "./util.ts";

/** view: look only. act: also answer, write, start and stop, within the limits of remote.ts. */
export type Scope = "view" | "act";
export interface Device {
  id: string;
  name: string;
  scope: Scope;
  createdAt: number;
  lastSeen: number;
  push: Subscription | null;
  /** Text of messages may appear in notifications. */ details: boolean;
}
const CODE_MS = 5 * 60_000;
const TRIES = 5;
const IDLE_MS = 90 * 86400_000;

export function beginDevices() {
  db.run(
    "CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, hash TEXT, scope TEXT, createdAt INTEGER, lastSeen INTEGER, push TEXT, details INTEGER DEFAULT 0)",
  );
  db.run("CREATE TABLE IF NOT EXISTS audit(at INTEGER, device TEXT, action TEXT, target TEXT)");
  db.query("DELETE FROM audit WHERE at<?").run(now() - 60 * 86400_000);
}
const digest = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const row = (r: any): Device => ({
  id: r.id,
  name: r.name,
  scope: r.scope === "act" ? "act" : "view",
  createdAt: r.createdAt,
  lastSeen: r.lastSeen,
  push: r.push ? JSON.parse(r.push) : null,
  details: !!r.details,
});
export const devices = (): Device[] => (db.query("SELECT * FROM devices ORDER BY createdAt").all() as any[]).map(row);
export const device = (id: string) => devices().find((d) => d.id === id);

// ---------------------------------------------------------------- pairing
let offer: { hash: string; until: number; tries: number; scope: Scope } | null = null;
/** Starts pairing. Called on the Mac only; a new code cancels the previous one. */
export function offerCode(scope: Scope): { code: string; until: number } {
  const n = crypto.getRandomValues(new Uint32Array(2));
  const code = String(n[0] % 10000).padStart(4, "0") + String(n[1] % 10000).padStart(4, "0");
  offer = { hash: digest(code), until: now() + CODE_MS, tries: 0, scope };
  return { code, until: offer.until };
}
export const cancelCode = () => (offer = null);
export const pairing = () => (offer && offer.until > now() ? { until: offer.until } : null);
/** One success or five mistakes end the offer. Returns the cookie value for the phone. */
export function redeem(code: string, name: string): { cookie: string; device: Device } | null {
  if (!offer || offer.until < now()) return null;
  if (!same(digest(code.replace(/\D/g, "")), offer.hash)) {
    if (++offer.tries >= TRIES) offer = null;
    return null;
  }
  const id = rid(12);
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const label =
    name
      .replace(/[^\p{L}\p{N} .,'’()-]/gu, "")
      .trim()
      .slice(0, 40) || "iPhone";
  db.query("INSERT INTO devices VALUES(?,?,?,?,?,?,NULL,0)").run(id, label, digest(secret), offer.scope, now(), now());
  offer = null;
  return { cookie: `${id}.${secret}`, device: device(id)! };
}

// ---------------------------------------------------------------- access
/** The device behind a cookie, or null. A phone that was not used for 90 days has to pair again. */
export function authenticate(cookie: string | undefined): Device | null {
  const m = cookie?.match(/^([a-z2-7]{12})\.([\w-]{43})$/);
  if (!m) return null;
  const r = db.query("SELECT * FROM devices WHERE id=?").get(m[1]) as any;
  if (!r || !same(digest(m[2]), r.hash)) return null;
  if (now() - r.lastSeen > IDLE_MS) {
    revoke(r.id);
    return null;
  }
  if (now() - r.lastSeen > 60_000) db.query("UPDATE devices SET lastSeen=? WHERE id=?").run(now(), r.id);
  return row(r);
}
const onRevoke = new Set<(id: string) => void>();
export const whenRevoked = (f: (id: string) => void) => onRevoke.add(f);
export function revoke(id: string) {
  db.query("DELETE FROM devices WHERE id=?").run(id);
  for (const f of onRevoke) f(id);
}
export function change(id: string, p: { name?: string; scope?: Scope; details?: boolean; push?: Subscription | null }) {
  const d = device(id);
  if (!d) return;
  const n = { ...d, ...p };
  db.query("UPDATE devices SET name=?,scope=?,details=?,push=? WHERE id=?").run(
    n.name.slice(0, 40),
    n.scope,
    n.details ? 1 : 0,
    n.push ? JSON.stringify(n.push) : null,
    id,
  );
  if (p.scope && p.scope !== d.scope) for (const f of onRevoke) f(id); // open connections must not keep the old rights
}

// ---------------------------------------------------------------- what phones did
export const record = (dev: string, action: string, target = "") =>
  db.query("INSERT INTO audit VALUES(?,?,?,?)").run(now(), dev, action, target.slice(0, 200));
export const activity = (n = 60) =>
  db.query("SELECT at,device,action,target FROM audit ORDER BY at DESC LIMIT ?").all(n) as {
    at: number;
    device: string;
    action: string;
    target: string;
  }[];
