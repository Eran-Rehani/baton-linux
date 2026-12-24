// Three scripted Overleaf projects, their folders, and what the tests of the review do with them again and again.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { begin, card, say, session, use } from "./connection-kit.ts";
import { startOverleaf } from "./fake-overleaf.ts";
import { call, home } from "./harness.ts";
export const KEY = "olp_" + "k".repeat(36),
  A = "0123456789abcdef01234567",
  B = "89abcdef0123456789abc403", // a number that also means "forbidden"
  C = "aaaaaaaaaaaaaaaaaaaaaaaa",
  o = startOverleaf(KEY),
  LONG = "Start of a paragraph that is one long line, as Overleaf's editor makes them. " + "x".repeat(700) + " The value is 5.0.";
const doc = (title: string, body = "Text.") => `\\documentclass{article}\n\\title{${title}}\n\\begin{document}\n${body}\n\\end{document}\n`;
export let id = "",
  u = "";
export async function open(more: Record<string, string> = {}) {
  o.project(A, {
    ...more,
    "main.tex": doc("Flows", LONG),
    "ch1.tex": "One.\nTwo.\n",
    "ch2.tex": "Alpha.\n",
    ".gitattributes": "*.tex -diff\n",
  });
  o.project(B, { "main.tex": doc("Others") });
  o.project(C, { "main.tex": doc(".") });
  await begin({ BATON_OVERLEAF: o.url });
  ({ id } = await call("connectionAdd", { service: "overleaf", token: KEY, project: A }));
  await call("connectionSet", { id, set: { read: "free" } });
  u = await session();
}
export const root = join(home, "Overleaf"),
  at = (p: string) => join(root, "Flows", p),
  here = (p: string) => readFileSync(at(p), "utf8"),
  write = (p: string, t: string) => (mkdirSync(dirname(at(p)), { recursive: true }), writeFileSync(at(p), t)),
  push = (message = "m", project = "Flows") => use(u, "overleaf", "push_folder", { project, message }, 20000),
  change = (changes: any[], project = "Flows") => use(u, "overleaf", "change_files", { project, message: "m", changes }, 20000),
  /** Answers the card, and gives back what was on it and what the agent got. */
  decide = async (r: Promise<string>, choice: string, meanwhile = () => {}) => {
    const p = await card(u);
    meanwhile();
    await say(u, p, choice);
    return { files: p.files as any[], text: await r };
  };
