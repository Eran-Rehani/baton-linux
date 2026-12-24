// Web Push to the owner's paired phones. Messages are encrypted for the phone (RFC 8291) and signed with a key that never
// leaves this Mac (RFC 8292), so Apple's push service relays them without being able to read them.
import { appendFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { DATA, log, readJson, writeJson } from "./util.ts";

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}
export interface PushMessage {
  title: string;
  body: string;
  uid?: string;
  kind: "needs" | "done" | "test" | "job";
  badge?: number;
}
const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const DH = { name: "ECDH", namedCurve: "P-256" } as const;
const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as Uint8Array).toString("base64url");
const un64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
const cat = (...p: Uint8Array[]) => new Uint8Array(Buffer.concat(p));

/** Only real push services. A paired client could otherwise make this Mac send requests anywhere. */
export function pushHost(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return (
      u.protocol === "https:" &&
      !u.username &&
      !u.port &&
      /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/.test(u.hostname)
    );
  } catch {
    return false;
  }
}

let keys: Promise<{ pub: string; key: CryptoKey }> | null = null;
/** The Mac's own signing key, created on first use. */
export function vapid() {
  return (keys ??= (async () => {
    await null;
    const file = join(DATA, "push-key.json");
    let jwk = readJson<JsonWebKey>(file);
    if (!jwk?.d) {
      const pair = (await crypto.subtle.generateKey(EC, true, ["sign", "verify"])) as CryptoKeyPair;
      jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
      writeJson(file, jwk);
      chmodSync(file, 0o600);
    }
    const key = await crypto.subtle.importKey("jwk", jwk, EC, false, ["sign"]);
    return { pub: b64(cat(new Uint8Array([4]), un64(jwk.x!), un64(jwk.y!))), key };
  })());
}
async function authorization(endpoint: string, now = Date.now()) {
  const { pub, key } = await vapid();
  // The contact is a neutral placeholder: the push service gets no personal address and no machine name.
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: "https://example.com/baton" };
  const head = b64(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" }))) + "." + b64(enc.encode(JSON.stringify(claims)));
  return `vapid t=${head}.${b64(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head)))}, k=${pub}`;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const k = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  const p = { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource };
  return new Uint8Array(await crypto.subtle.deriveBits(p, k, bytes * 8));
}
/** aes128gcm body for one receiver (RFC 8188 header, one record). */
export async function encrypt(sub: Subscription, text: string): Promise<Uint8Array> {
  const receiver = un64(sub.keys.p256dh);
  const pair = (await crypto.subtle.generateKey(DH, true, ["deriveBits"])) as CryptoKeyPair;
  const mine = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const theirs = await crypto.subtle.importKey("raw", receiver as BufferSource, DH, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs } as any, pair.privateKey, 256));
  const ikm = await hkdf(un64(sub.keys.auth), shared, cat(enc.encode("WebPush: info\0"), receiver, mine), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const iv = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"]);
  const plain = cat(enc.encode(text), new Uint8Array([2])); // 2 marks the last record
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, plain as BufferSource));
  return cat(salt, new Uint8Array([0, 0, 16, 0, mine.length]), mine, sealed);
}

export type PushResult = "sent" | "gone" | "failed";
export async function send(sub: Subscription, m: PushMessage, post: typeof fetch = fetch): Promise<PushResult> {
  if (!pushHost(sub.endpoint)) return "failed";
  if (process.env.BATON_PUSH_SINK) {
    appendFileSync(process.env.BATON_PUSH_SINK, JSON.stringify(m) + "\n"); // tests read what would have been sent
    return "sent";
  }
  const urgent = m.kind === "needs" || m.kind === "test";
  // One notice per session: a newer one replaces the older one on the phone.
  const topic = b64(new Uint8Array(new Bun.CryptoHasher("sha256").update(`${m.kind}:${m.uid || ""}`).digest())).slice(0, 32);
  try {
    const r = await post(sub.endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
      headers: {
        authorization: await authorization(sub.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: urgent ? "86400" : "21600",
        urgency: urgent ? "high" : "normal",
        topic,
      },
      body: (await encrypt(sub, JSON.stringify(m))) as BodyInit,
    });
    if (r.status === 404 || r.status === 410) return "gone";
    if (!r.ok) log("push refused", r.status, (await r.text()).slice(0, 200));
    return r.ok ? "sent" : "failed";
  } catch (e) {
    log("push", (e as Error).message);
    return "failed";
  }
}
