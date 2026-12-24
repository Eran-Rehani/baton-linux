// Pairing and push encryption, checked against an independent receiver written from the RFCs.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BATON_DATA = mkdtempSync(join(tmpdir(), "baton-unit-"));
const { openDb, db } = await import("../core/db.ts").then((m) => ({ openDb: m.openDb, db: () => m.db }));
const D = await import("../core/devices.ts");
const P = await import("../core/push.ts");
beforeAll(() => {
  openDb(":memory:");
  D.beginDevices();
});
afterAll(() => rmSync(process.env.BATON_DATA!, { recursive: true, force: true }));

describe("pairing", () => {
  test("a code works once, and the secret is stored only as a hash", () => {
    const { code } = D.offerCode("act");
    expect(code).toMatch(/^\d{8}$/);
    const r = D.redeem(`${code.slice(0, 4)} ${code.slice(4)}`, "Somebody’s iPhone <script>")!;
    expect(r.device).toMatchObject({ name: "Somebody’s iPhone script", scope: "act" });
    expect(D.redeem(code, "second")).toBeNull();
    expect(JSON.stringify(db().query("SELECT * FROM devices").all())).not.toContain(r.cookie.split(".")[1]);
    expect(D.authenticate(r.cookie)?.id).toBe(r.device.id);
  });
  test("five mistakes end the offer, and a new offer cancels the old one", () => {
    const { code } = D.offerCode("view");
    const wrong = code === "00000000" ? "00000001" : "00000000";
    for (let i = 0; i < 5; i++) expect(D.redeem(wrong, "x")).toBeNull();
    expect(D.redeem(code, "x")).toBeNull();
    const a = D.offerCode("view").code;
    const b = D.offerCode("view").code;
    if (a !== b) expect(D.redeem(a, "x")).toBeNull();
    expect(D.redeem(b, "x")).not.toBeNull();
  });
  test("a changed secret, a foreign id, a revoked or long unused phone gets nothing", () => {
    const r = D.redeem(D.offerCode("act").code, "Phone")!;
    const [id, s] = r.cookie.split(".");
    for (const c of [undefined, "", id, `${id}.`, `${id}.${s.slice(1)}A`, `aaaaaaaaaaaa.${s}`, r.cookie + "x", `${r.cookie}' OR 1=1`])
      expect(D.authenticate(c)).toBeNull();
    let closed = "";
    D.whenRevoked((x) => (closed = x));
    D.change(id, { scope: "view" });
    expect(closed).toBe(id); // open connections end when rights shrink
    db().query("UPDATE devices SET lastSeen=0 WHERE id=?").run(id);
    expect(D.authenticate(r.cookie)).toBeNull();
    expect(D.device(id)).toBeUndefined();
  });
});

describe("push", () => {
  const un = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
  const hk = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, n: number) =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt, info } as any,
        await crypto.subtle.importKey("raw", ikm as any, "HKDF", false, ["deriveBits"]),
        n * 8,
      ),
    );
  async function phone() {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const auth = crypto.getRandomValues(new Uint8Array(16));
    const sub = {
      endpoint: "https://web.push.apple.com/QTest",
      keys: { p256dh: Buffer.from(pub).toString("base64url"), auth: Buffer.from(auth).toString("base64url") },
    };
    const open = async (body: Uint8Array) => {
      const salt = body.slice(0, 16);
      const n = body[20];
      const sender = body.slice(21, 21 + n);
      const key = await crypto.subtle.importKey("raw", sender, { name: "ECDH", namedCurve: "P-256" }, false, []);
      const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: key } as any, pair.privateKey, 256));
      const t = new TextEncoder();
      const ikm = await hk(auth, secret, new Uint8Array([...t.encode("WebPush: info\0"), ...pub, ...sender]), 32);
      const cek = await crypto.subtle.importKey(
        "raw",
        (await hk(salt, ikm, t.encode("Content-Encoding: aes128gcm\0"), 16)) as any,
        "AES-GCM",
        false,
        ["decrypt"],
      );
      const plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: await hk(salt, ikm, t.encode("Content-Encoding: nonce\0"), 12) } as any,
          cek,
          body.slice(21 + n),
        ),
      );
      expect(plain.at(-1)).toBe(2);
      return JSON.parse(new TextDecoder().decode(plain.slice(0, -1)));
    };
    return { sub, open };
  }
  test("only the phone can read it, and the sender proves itself", async () => {
    const p = await phone();
    let req: any;
    const post = (async (url: string, o: any) => ((req = { url, ...o }), new Response(null, { status: 201 }))) as any;
    const m = { title: "Claude 2 needs you", body: "simulations", uid: "claude-2:x", kind: "needs" as const, badge: 1 };
    expect(await P.send(p.sub, m, post)).toBe("sent");
    expect(await p.open(new Uint8Array(req.body))).toEqual(m);
    expect(Buffer.from(req.body).includes("Claude")).toBe(false);
    expect(req.headers).toMatchObject({ "content-encoding": "aes128gcm", urgency: "high" });
    const [, jwt, k] = req.headers.authorization.match(/^vapid t=(.+), k=(.+)$/);
    const [h, c, s] = jwt.split(".");
    const key = await crypto.subtle.importKey("raw", un(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, un(s), new TextEncoder().encode(`${h}.${c}`))).toBe(true);
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(claims.aud).toBe("https://web.push.apple.com");
    expect(claims.exp - Date.now() / 1000).toBeLessThan(86400);
    expect(JSON.stringify(claims)).not.toMatch(/@|someone|\.ts\.net/);
    expect(statSync(join(process.env.BATON_DATA!, "push-key.json")).mode & 0o77).toBe(0);
  });
  test("an expired subscription is recognised, and nothing is sent anywhere else", async () => {
    const p = await phone();
    const m = { title: "t", body: "b", kind: "done" as const };
    expect(await P.send(p.sub, m, (async () => new Response(null, { status: 410 })) as any)).toBe("gone");
    let called = false;
    const spy = (async () => ((called = true), new Response(null))) as any;
    for (const e of [
      "http://web.push.apple.com/x",
      "https://127.0.0.1/x",
      "https://web.push.apple.com.evil.example/x",
      "https://evil.example/push.apple.com",
      "https://web.push.apple.com:8443/x",
      "https://a@web.push.apple.com/x",
      "file:///etc/passwd",
      "x",
    ])
      expect(await P.send({ ...p.sub, endpoint: e }, m, spy)).toBe("failed");
    expect(called).toBe(false);
  });
});
