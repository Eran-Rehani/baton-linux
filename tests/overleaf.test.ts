// Overleaf projects through a real Git server on this Mac.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startOverleaf } from "./fake-overleaf.ts";
import { S, call, data, down, events, extra, has, home, items, start, until, up } from "./harness.ts";

const KEY = "olp_" + "k".repeat(36),
  A = "0123456789abcdef01234567",
  B = "89abcdef0123456789abcdef",
  o = startOverleaf(KEY),
  MAIN = "\\documentclass{article}\n\\title{On \\emph{shear} flows}\n\\begin{document}\nThe flow is slow.\n\\input{ch1}\n\\end{document}\n";
let id = "",
  u = "";
beforeAll(async () => {
  o.project(A, { "main.tex": MAIN, "ch1.tex": "One.\nTwo.\nTwo.\nThree.\n", "פרק.tex": "שלום\n", "fig/a.png": "\0\x01binary" });
  o.project(B, { "note.tex": "No title here\n" });
  Object.assign(extra, { BATON_SECRETS: join(home, "secrets.json"), BATON_OVERLEAF: o.url });
  await up();
}, 20000);
afterAll(async () => {
  await down();
  o.stop();
});
const folder = join(home, "Overleaf/On shear flows"),
  local = (p: string) => readFileSync(join(folder, p), "utf8"),
  conn = () =>
    events
      .filter((e) => e.t === "connections")
      .at(-1)
      ?.list.find((c: any) => c.id === id),
  use = async (tool: string, args: any = {}): Promise<string> => {
    const n = (await items(u)).filter((i) => i.k === "text").length;
    await call("send", { uid: u, text: "mcp use_connection " + JSON.stringify({ connection: "overleaf", tool, arguments: args }) });
    for (let i = 0; i < 400; i++) {
      const l = (await items(u)).filter((x) => x.k === "text" && !x.partial);
      if (l.length > n && S.get(u)?.status === "idle") return l.at(-1).text;
      await Bun.sleep(25);
    }
    throw new Error("no answer");
  },
  card = (): Promise<any> => until(() => S.get(u)?.pending[0], 9000),
  say = (p: any, choice: string) => call("answer", { uid: u, id: p.id, answer: { choice } });

describe("overleaf", () => {
  test("a wrong key leaves nothing behind", async () => {
    await expect(
      call("connectionAdd", { service: "overleaf", token: "olp_wrong", project: `https://www.overleaf.com/project/${A}` }),
    ).rejects.toThrow("does not take the key");
    await expect(call("connectionAdd", { service: "overleaf", token: KEY, project: "https://www.overleaf.com/project" })).rejects.toThrow(
      "address of an Overleaf project",
    );
    await expect(call("connectionAdd", { service: "overleaf", token: KEY, project: "ffffffffffffffffffffffff" })).rejects.toThrow(
      "no such project",
    );
    expect((await call("boot")).connections).toEqual([]);
    expect(readFileSync(join(home, "secrets.json"), "utf8").trim()).toBe("{}");
    expect(existsSync(folder)).toBe(false);
  });
  test("a project becomes a folder named after its title, without the key in it", async () => {
    ({ id } = await call("connectionAdd", { service: "overleaf", token: KEY, project: `https://www.overleaf.com/project/${A}#x` }));
    expect(conn()).toMatchObject({ state: "ok", projects: [{ id: A, name: "On shear flows", folder: "~/Overleaf/On shear flows" }] });
    expect(local("main.tex")).toBe(MAIN);
    // Plain files, and nothing of Git: no settings that somebody could change.
    expect(readdirSync(folder).sort()).toEqual(["ch1.tex", "fig", "main.tex", "פרק.tex"]);
    for (const f of readdirSync(data, { recursive: true, withFileTypes: true }))
      if (f.isFile()) expect(readFileSync(join(f.parentPath, f.name)).includes(KEY)).toBe(false);
    await expect(call("projectAdd", { id, link: A })).rejects.toThrow("already here");
    expect(await call("projectAdd", { id, link: `https://git.overleaf.com/${B}` })).toMatchObject({ name: "Project " + B.slice(-6) });
    await call("projectRemove", { id, project: B });
    expect(existsSync(join(home, "Overleaf", "Project " + B.slice(-6), "note.tex"))).toBe(true);
    await call("connectionSet", { id, set: { read: "free" } });
    u = await start("claude-2", "hello");
    await has(u, "You said hello");
  });
  test("agents read what is at Overleaf now", async () => {
    o.edit(A, { "ch1.tex": "One.\nTwo.\nTwo.\nThree!\n" });
    await Bun.sleep(50);
    expect(await use("list_projects")).toContain("On shear flows: ~/Overleaf/On shear flows");
    await call("connectionSet", { id, set: { name: "Overleaf" } });
    const l = await use("list_files");
    expect(l).toContain("4 files");
    expect(l).toContain("פרק.tex (9 bytes)");
    expect(await use("read_file", { path: "main.tex" })).toContain("The flow is slow.");
    expect(await use("read_file", { path: "main.tex", from_line: 4, lines: 1 })).toContain("Lines 4 to 4 of 7\nThe flow is slow.");
    expect(await use("read_file", { path: "fig/a.png" })).toContain("is not a text");
    expect(await use("search", { text: "FLOW" })).toContain("main.tex:4:The flow is slow.");
    for (const path of ["../../secrets.json", "/etc/hosts", ".git/config", "fig/../../x", "a//b", ""])
      expect(await use("read_file", { path })).toContain("ERROR");
  });
  test("a change is shown as a difference, sent after the yes, and the folder follows", async () => {
    const go = use("change_files", {
        message: "Faster flow",
        changes: [
          { path: "main.tex", edits: [{ old: "slow", new: "fast $&" }] },
          { path: "new/ch2.tex", content: "Two\n" },
        ],
      }),
      p = await card();
    expect(p).toMatchObject({ tool: "Overleaf", title: "On shear flows: Faster flow" });
    expect(p.fields).toBeUndefined();
    expect(p.files.map((f: any) => [f.path, f.add, f.del])).toEqual([
      ["main.tex", 1, 1],
      ["new/ch2.tex", 1, 0],
    ]);
    expect(p.files[0].diff).toContain("+The flow is fast $&.");
    expect(o.read(A, "main.tex")).toBe(MAIN);
    await say(p, "ok");
    expect(await go).toContain("Changed at Overleaf: main.tex, new/ch2.tex");
    expect(o.read(A, "main.tex")).toContain("The flow is fast $&.");
    expect(o.read(A, "new/ch2.tex")).toBe("Two\n");
    expect(local("main.tex")).toContain("fast $&");
    expect(o.log(A)[0]).toBe("Baton|Faster flow");
  });
  test("files are taken away, and a folder can take the place of one", async () => {
    o.edit(A, { "old.tex": "old\n", part: "a file\n" });
    const go = use("change_files", {
        message: "Tidy",
        changes: [
          { path: "part/one.tex", content: "1\n" },
          { path: "part", delete: true },
          { path: "old.tex", delete: true },
        ],
      }),
      p = await card();
    expect(p.files.map((f: any) => [f.path, f.add, f.del])).toEqual([
      ["part/one.tex", 1, 0],
      ["part", 0, 1],
      ["old.tex", 0, 1],
    ]);
    expect(p.files[2].diff).toBe("⋯ Removes the file\n@@ -1 +0 @@\n-old");
    await say(p, "ok");
    expect(await go).toContain("Changed at Overleaf");
    expect(o.files(A).filter((f) => /^(part|old)/.test(f))).toEqual(["part/one.tex"]);
    expect(local("part/one.tex")).toBe("1\n");
    expect(existsSync(join(folder, "old.tex"))).toBe(false);
    const back = use("change_files", { message: "Tidy", changes: [{ path: "part/one.tex", delete: true }] });
    await say(await card(), "ok");
    await back;
    expect(existsSync(join(folder, "part"))).toBe(false);
  });
  test("what cannot be done is said without a question", async () => {
    const no = async (changes: any[], why: string) => {
      expect(await use("change_files", { message: "x", changes })).toContain(why);
      expect(S.get(u)?.pending).toEqual([]);
    };
    await no([{ path: "ch1.tex", edits: [{ old: "Two.", new: "2" }] }], "occurs 2 times");
    await no([{ path: "ch1.tex", edits: [{ old: "Nine", new: "9" }] }], "occurs 0 times");
    await no([{ path: "../x.tex", content: "x" }], "Not a path inside the project");
    await no([{ path: ".GIT/hooks/pre-push", content: "x" }], "Not a path inside the project");
    await no([{ path: "fig/a.png", content: "x" }], "not a UTF-8 text");
    await no([{ path: "ch1.tex", content: "One.\nTwo.\nTwo.\nThree!\n" }], "Nothing would change");
    await no([{ path: "ch1.tex" }], 'give "edits"');
  });
  test("a co-author who writes while the card is open is never overwritten", async () => {
    const go = use("change_files", { message: "Rewrite", changes: [{ path: "ch1.tex", content: "All new.\n" }] }),
      p = await card();
    o.edit(A, { "ch1.tex": "One.\nCo-author was here.\n" });
    await say(p, "ok");
    expect(await go).toContain("have changed since the user looked");
    expect(o.read(A, "ch1.tex")).toBe("One.\nCo-author was here.\n");
    // Something else that was changed meanwhile does not matter.
    const two = use("change_files", { message: "Again", changes: [{ path: "ch1.tex", edits: [{ old: "One.", new: "1." }] }] }),
      q = await card();
    o.edit(A, { "פרק.tex": "שלום עולם\n" });
    await say(q, "ok");
    expect(await two).toContain("Changed at Overleaf: ch1.tex");
    expect(o.read(A, "ch1.tex")).toBe("1.\nCo-author was here.\n");
    expect(o.read(A, "פרק.tex")).toBe("שלום עולם\n");
  });
  test("the folder is sent without what LaTeX makes, together with what others did", async () => {
    writeFileSync(join(folder, "main.tex"), local("main.tex").replace("fast $&", "supersonic"));
    for (const f of ["main.aux", "main.log", "main.pdf", "main.synctex.gz", "main.fdb_latexmk"])
      writeFileSync(join(folder, f), "made here");
    writeFileSync(join(folder, "fig/plot.pdf"), "%PDF a figure\0");
    // Agents like to make a Git of their own. It is theirs, and changes nothing here.
    for (const a of [
      ["init", "-q"],
      ["add", "-A"],
      ["-c", "user.name=A", "-c", "user.email=a@b", "commit", "-qm", "own step"],
    ])
      expect(Bun.spawnSync(["git", ...a], { cwd: folder }).exitCode).toBe(0);
    writeFileSync(join(folder, "new/ch2.tex"), "Two and a half\n");
    o.edit(A, { "ch3.tex": "Three by a co-author\n" });
    const go = use("push_folder", { message: "Supersonic" }),
      p = await card();
    expect(p.files.map((f: any) => f.path).sort()).toEqual(["fig/plot.pdf", "main.tex", "new/ch2.tex"]);
    expect(p.choices[1]).toMatchObject({ id: "always", label: "Always for this project" });
    await say(p, "ok");
    expect(await go).toContain("Sent to Overleaf:");
    expect(o.read(A, "main.tex")).toContain("supersonic");
    expect(o.files(A).sort()).toEqual(["ch1.tex", "ch3.tex", "fig/a.png", "fig/plot.pdf", "main.tex", "new/ch2.tex", "פרק.tex"]);
    expect(local("ch3.tex")).toBe("Three by a co-author\n");
    expect(readFileSync(join(folder, "main.pdf"), "utf8")).toBe("made here");
    expect(await use("list_files")).not.toContain("not at Overleaf yet");
    expect(await use("push_folder", { message: "Nothing" })).toContain("the same as Overleaf's version");
  });
  test("two changes in the same place are not put together by a machine", async () => {
    writeFileSync(join(folder, "ch3.tex"), "Three by me\n");
    o.edit(A, { "ch3.tex": "Three by somebody else\n" });
    expect(await use("push_folder", { message: "x" })).toContain("Changed here and at Overleaf in the same places: ch3.tex");
    expect(o.read(A, "ch3.tex")).toBe("Three by somebody else\n");
    expect(local("ch3.tex")).toBe("Three by me\n"); // nothing here is lost
    writeFileSync(join(folder, "ch3.tex"), "Three by a co-author\n");
  });
  test("a changed folder after the look is not sent; a yes for the project holds", async () => {
    const a = use("change_files", { message: "a", changes: [{ path: "a.tex", content: "a\n" }] });
    await say(await card(), "always");
    expect(await a).toContain("Changed");
    expect(await use("change_files", { message: "b", changes: [{ path: "b.tex", content: "b\n" }] })).toContain(
      "Changed at Overleaf: b.tex",
    );
    u = await start("claude-2", "hello again");
    await has(u, "You said hello again");
    writeFileSync(join(folder, "c.tex"), "c\n");
    const go = use("push_folder", { message: "c" }),
      p = await card();
    writeFileSync(join(folder, "c.tex"), "something else\n");
    await say(p, "ok");
    expect(await go).toContain("have changed since the user looked");
    expect(o.files(A)).not.toContain("c.tex");
  });
  test("the key comes from the helper only, and only for Overleaf's address", async () => {
    const ask = (what: string, input: string) =>
      Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "../core/main.ts"), "credential", id, what], {
        stdin: new TextEncoder().encode(input),
        env: { PATH: process.env.PATH!, HOME: home, BATON_DATA: data, BATON_SECRETS: join(home, "secrets.json"), BATON_OVERLEAF: o.url },
      }).stdout.toString();
    const host = new URL(o.url).host;
    expect(ask("get", `protocol=http\nhost=${host}\n\n`)).toBe(`username=git\npassword=${KEY}\n`);
    for (const [w, i] of [
      ["get", "protocol=https\nhost=github.com\n"],
      ["get", `protocol=https\nhost=${host}\n`],
      ["store", `protocol=http\nhost=${host}\n`],
    ])
      expect(ask(w, i)).toBe("");
    expect(o.asked).toContain("with key");
    const w = events.filter((e) => e.t === "connections").at(-1)!;
    expect(JSON.stringify(w)).not.toContain(KEY);
  });
});
