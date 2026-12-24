// A complete synthetic world for design work and screenshots: scripted agents, scripted machines, a scripted Tailscale and one paired phone.
// Usage: demo.ts [seconds to live]. Prints the address of the Mac interface and of the phone interface.
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startOverleaf } from "./fake-overleaf.ts";
import { startService } from "./fake-service.ts";
import { fakeSsh } from "./fake-ssh.ts";
import { makeHome } from "./home.ts";
import { fakeTailscale, proxy } from "./phone-proxy.ts";

const NAME = "mac.tail0.ts.net",
  WHO = "owner@example.org",
  TOKEN = "demodemodemodemodemodemodemodemo",
  gate = 48100 + Math.floor(Math.random() * 400),
  root = join(import.meta.dir, ".."),
  home = realpathSync(mkdtempSync(join(tmpdir(), "baton-demo-"))),
  data = join(home, "Library/Application Support/Baton"),
  h = makeHome(home, process.execPath, { fakeClaude: true });
writeFileSync(join(home, "tailscale"), fakeTailscale(process.execPath, NAME, WHO, join(home, "net.json")), { mode: 0o755 });
const ssh = fakeSsh(home);
writeFileSync(join(home, "handheld-on"), "");
// Accounts at scripted services, connected the way the owner would do it. The scripted browser follows every page by itself.
const google = startService({ asks: ["send_message"] }),
  github = startService({ auth: "key" }),
  latex = startOverleaf("demo-key"),
  CLIENT = "1-demo.apps.googleusercontent.com",
  PAPER = "0123456789abcdef01234567";
google.known(CLIENT);
latex.project(PAPER, { "main.tex": "\\title{Closures for channel flow}\n\\begin{document}\nThe flow is slow.\n\\end{document}\n" });
writeFileSync(join(home, "browser"), `#!/bin/sh\n[ -e "${home}/no-browser" ] || curl -sL --max-time 5 "$1" > /dev/null &\n`, {
  mode: 0o755,
});
const parts = Object.fromEntries(["gmail", "calendar", "drive", "docs", "sheets", "slides", "tasks"].map((p) => [p, google.url]));
const core = Bun.spawn([process.execPath, "run", join(root, "core/main.ts")], {
  env: {
    ...ssh,
    PATH: process.env.PATH!,
    HOME: home,
    BATON_DATA: data,
    BATON_KEEP: "1",
    BATON_TOKEN: TOKEN,
    BATON_PORT: process.env.BATON_PORT || "0",
    BATON_UI: join(root, "dist/ui"),
    BATON_TAILSCALE: join(home, "tailscale"),
    BATON_GATE_PORT: String(gate),
    BATON_AWAY: "0",
    BATON_PUSH_SINK: join(home, "push.log"),
    BATON_SECRETS: join(home, "secrets.json"),
    BATON_OPEN: join(home, "browser"),
    BATON_OVERLEAF: latex.url,
    BATON_SERVICES: JSON.stringify({ ...parts, github: github.url }),
  },
  stdout: "pipe",
  stderr: "inherit",
});
const end = () => {
  core.kill();
  latex.stop();
  rmSync(home, { recursive: true, force: true });
  process.exit(0);
};
process.on("SIGTERM", end);
process.on("SIGINT", end);
let port = "";
const lines = (core.stdout as ReadableStream<Uint8Array>).getReader();
while (!port) port = new TextDecoder().decode((await lines.read()).value).match(/ready (\d+)/)?.[1] || "";
await Bun.spawn([process.execPath, "run", join(import.meta.dir, "seed.ts"), data, h.wb], { stdout: "ignore" }).exited;

const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-baton-token": TOKEN } } as any),
  waits = new Map<number, (v: any) => void>();
let n = 0;
await new Promise((ok) => (ws.onopen = ok));
ws.onmessage = (e) => {
  const d = JSON.parse(String(e.data));
  if (!d.t) waits.get(d.id)?.(d.r);
};
const call = (m: string, p: any = {}) =>
  new Promise<any>((ok) => {
    waits.set(++n, ok);
    ws.send(JSON.stringify({ id: n, m, p }));
  });
const add = async (p: any) => {
  const { id } = await call("connectionAdd", p);
  while ((await call("boot")).connections.find((c: any) => c.id === id)?.state === "busy") await Bun.sleep(50);
  return id as string;
};
await add({ service: "google", clientId: CLIENT, clientSecret: "demo" });
await add({ service: "github", token: github.knobs.key });
await add({ service: "overleaf", token: "demo-key", project: PAPER });
// One agent has looked something up in the mail and now wants to send one.
const PROMPT = "Ask the group whether somebody still has the output of run 14",
  via = (connection: string, tool: string, args: any) => "mcp use_connection " + JSON.stringify({ connection, tool, arguments: args });
writeFileSync(
  join(h.wb, "report/.story.json"),
  JSON.stringify({
    [PROMPT]: [
      "I will look for the list of runs first, so that the question is precise.",
      via("gmail", "search_mail", { query: "run 14 strong field" }),
      via("overleaf", "search", { text: "flow" }),
      "Run 14 is the strong-field case at 256³. It is not in the shared folder, so I ask the group.",
      via("gmail", "send_message", {
        to: ["group@example.org"],
        cc: ["adviser@example.org"],
        subject: "Output of run 14 (strong field)",
        body: "Hi all,\n\nthe output of run 14 (strong field, 256³) is missing in the shared folder. Does anyone still have a copy?\n\nThank you!",
      }),
      "Sent. I will continue as soon as there is an answer.",
    ],
  }),
);
const u = await call("start", { account: "claude-2", cwd: join(h.wb, "report"), prompt: PROMPT, access: "ask" });
for (let yes = 0; yes < 2;) {
  const p = (await call("boot")).sessions.find((s: any) => s.uid === u)?.pending[0];
  if (p) {
    await call("answer", { uid: u, id: p.id, answer: { choice: "ok" } });
    yes++;
  }
  await Bun.sleep(60);
}
await call("phonesOn", { on: true });
const { code } = await call("pairStart", { scope: "act" }),
  phone = proxy(gate, NAME, WHO);
await fetch(phone.url + "/pair", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ code, name: "iPhone" }),
});
console.log(`mac http://127.0.0.1:${port}/?t=${TOKEN}\nphone ${phone.url}/`);
if (process.argv[2]) setTimeout(end, +process.argv[2] * 1000);
await core.exited;
