// The core with scripted agents and services, and what the tests of the connections do with them again and again.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { S, call, data, events, extra, has, home, items, start, until, up } from "./harness.ts";
export const secrets = join(home, "secrets.json");
/** Starts the core. The browser follows every page by itself. */
export async function begin(more: Record<string, string> = {}) {
  writeFileSync(join(home, "browser"), `#!/bin/sh\ncurl -sL --max-time 5 "$1" > /dev/null &\n`, { mode: 0o755 });
  Object.assign(extra, { BATON_SECRETS: secrets, BATON_OPEN: join(home, "browser"), ...more });
  await up();
}
export const conn = (id: string) =>
  events
    .filter((e) => e.t === "connections")
    .at(-1)
    ?.list.find((c: any) => c.id === id);
export const add = async (w: any, set?: any) => {
  const { id } = await call("connectionAdd", w);
  await until(() => conn(id)?.state === "ok");
  if (set) await call("connectionSet", { id, set });
  return conn(id) as any;
};
export const session = async (account = "claude-2", x: any = {}) => {
  const u = await start(account, "hello", x);
  await has(u, "You said hello");
  return u as string;
};
/** The agent calls one of Baton's two tools. The answer is the text it got. */
export const ask = async (uid: string, name: string, args: any = {}, ms = 9000): Promise<string> => {
  const said = async () => (await items(uid)).filter((i) => i.k === "text" && !i.partial),
    n = (await said()).length,
    t = Date.now();
  await call("send", { uid, text: `mcp ${name} ${JSON.stringify(args)}` });
  while (Date.now() - t < ms) {
    const l = await said();
    if (l.length > n && S.get(uid)?.status === "idle") return l.at(-1).text;
    await Bun.sleep(20);
  }
  throw new Error("no answer: " + S.get(uid)?.status);
};
export const use = (uid: string, connection: string, tool: string, args: any = {}, ms = 9000) =>
  ask(uid, "use_connection", { connection, tool, arguments: args }, ms);
export const card = (uid: string, not?: string): Promise<any> => until(() => S.get(uid)?.pending.find((p: any) => p.id !== not), 9000);
export const say = (uid: string, p: any, choice: string, text?: string) => call("answer", { uid, id: p.id, answer: { choice, text } });
/** Everywhere a login must never be: Baton's files and all that a window was sent. */
export const leaks = (word: string) => {
  const l = readdirSync(data, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && readFileSync(join(f.parentPath, f.name)).includes(word))
    .map((f) => f.name);
  return JSON.stringify(events).includes(word) ? [...l, "a window"] : l;
};
export const stored = (id: string) => {
  const s = existsSync(secrets) && JSON.parse(readFileSync(secrets, "utf8"))[id];
  return s ? JSON.parse(Buffer.from(s.split(":")[2], "base64").toString()) : null;
};
