// Puts a synthetic core into a representative state for the documentation screenshots.
setTimeout(() => process.exit(1), 20000);
const data = process.argv[2],
  wb = process.argv[3];
const core = await Bun.file(data + "/core.json").json();
const ws = new WebSocket(`ws://127.0.0.1:${core.port}/ws`, { headers: { "x-baton-token": core.token } } as any);
await new Promise((ok) => (ws.onopen = ok));
let n = 0;
const waits = new Map<number, (v: any) => void>(),
  sessions = new Map<string, any>();
ws.onmessage = (m) => {
  const d = JSON.parse(String(m.data));
  if (d.t === "sessions") for (const s of d.list) sessions.set(s.uid, s);
  else if (d.id && !d.t) {
    waits.get(d.id)?.(d.e ? Promise.reject(new Error(d.e)) : d.r);
    waits.delete(d.id);
  }
};
const call = (m: string, p: any = {}) =>
  new Promise<any>((ok) => {
    waits.set(++n, ok);
    ws.send(JSON.stringify({ id: n, m, p }));
  });
const cwd = wb + "/simulations";
while ((await call("boot")).indexing) await Bun.sleep(50); // folders are trusted because of earlier work, so that has to be known first
const u = await call("start", {
  account: "gemini-antigravity",
  cwd,
  prompt: "Limit the time step in the solver, with permission",
  model: "deep",
  effort: "high",
  access: "ask",
});
while (!sessions.get(u)?.pending?.length) await Bun.sleep(50);
await call("presence", { uid: null, focused: true });
await call("start", { account: "claude-1", cwd, prompt: "Repeat the runs at double resolution" });
const main = (await call("boot")).sessions.find((s: any) => s.title.startsWith("Stability"));
await call("trigger", {
  when: { type: "quota", account: "claude-work", window: "claude.session" },
  do: { type: "send", uid: main.uid, text: "Repeat the comparison at double resolution." },
  label: "Repeat the comparison at double resolution",
});
console.log("seeded");
process.exit(0);
export {};
