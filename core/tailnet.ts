// The private network of the owner's devices. Tailscale Serve gives the phone gateway a certificate and an address that only this network
// can reach; Funnel, which would open it to the internet, is never used.
import { existsSync } from "node:fs";
import { run } from "./util.ts";

/** Tests name their own program; then the real one is never used, also not when theirs is missing. */
const CLI = () =>
  (process.env.BATON_TAILSCALE
    ? [process.env.BATON_TAILSCALE]
    : [
        "/usr/bin/tailscale",
        "/usr/local/bin/tailscale",
        "/bin/tailscale",
        "/snap/bin/tailscale",
        "/opt/homebrew/bin/tailscale",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      ]
  ).find((p) => existsSync(p));
const ts = async (args: string[], timeout = 8000) => {
  const bin = CLI();
  return bin ? run([bin, ...args], { timeout }) : { code: 127, out: "", err: "Tailscale is not installed", timedOut: false, cut: false };
};
const json = (s: string): any => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};

export interface Tailnet {
  installed: boolean;
  running: boolean;
  /** This Mac's name in the network. */ name: string;
  /** The network account this Mac belongs to. Compared, never shown or logged. */ login: string;
  /** Certificates are allowed for this network. */ https: boolean;
  /** Phones and tablets that belong to the network. */ phones: { name: string; online: boolean }[];
}
export async function tailnet(): Promise<Tailnet> {
  const none = { installed: !!CLI(), running: false, name: "", login: "", https: false, phones: [] };
  if (!none.installed) return none;
  const j = json((await ts(["status", "--json"])).out);
  if (!j?.Self) return none;
  return {
    installed: true,
    running: j.BackendState === "Running",
    name: String(j.Self.DNSName || "")
      .replace(/\.$/, "")
      .toLowerCase(),
    login: String(j.User?.[j.Self.UserID]?.LoginName || ""),
    https: Array.isArray(j.CertDomains) && j.CertDomains.length > 0,
    phones: Object.values<any>(j.Peer || {})
      .filter((p) => /^(ios|ipados|android)$/i.test(p.OS))
      .map((p) => ({ name: String(p.HostName || "Phone"), online: !!p.Online })),
  };
}
/** What the standard HTTPS port of this Mac shows to the network. */
export async function serving(name: string, target: string): Promise<"ours" | "free" | "taken" | "public"> {
  const j = json((await ts(["serve", "status", "--json"])).out) || {};
  if (Object.values(j.AllowFunnel || {}).some(Boolean)) return "public";
  const at = j.Web?.[`${name}:443`]?.Handlers;
  if (!at) return j.TCP?.["443"] ? "taken" : "free";
  return Object.keys(at).length === 1 && at["/"]?.Proxy === target ? "ours" : "taken";
}
/** Shows the gateway to the private network. Only ever adds or removes Baton's own entry. */
export async function expose(name: string, target: string): Promise<{ ok: boolean; why?: string; link?: string }> {
  const now = await serving(name, target);
  if (now === "ours") return { ok: true };
  if (now === "public") return { ok: false, why: "Tailscale Funnel is on. Baton does not run next to a public address." };
  if (now === "taken") return { ok: false, why: "Another program already uses this Mac's Tailscale address." };
  const r = await ts(["serve", "--bg", "--https=443", target], 20_000),
    said = r.out + r.err,
    link = said.match(/https:\/\/login\.tailscale\.com\/\S+/)?.[0];
  if (r.code === 0 && (await serving(name, target)) === "ours") return { ok: true };
  if (link) return { ok: false, why: "Tailscale asks you to allow this once.", link };
  return { ok: false, why: said.trim().split("\n")[0]?.slice(0, 200) || "Tailscale did not accept the setting." };
}
/** True when Baton's entry is certainly gone. */
export async function unexpose(name: string, target: string): Promise<boolean> {
  const r = await ts(["serve", "status", "--json"]),
    j = r.code === 0 ? json(r.out) : null;
  if (!j) return false; // no answer is not an answer
  if (j.Web?.[`${name}:443`]?.Handlers?.["/"]?.Proxy !== target) return true;
  await ts(["serve", "--https=443", "off"]);
  return (await serving(name, target)) !== "ours";
}
