// The review of Overleaf: the card shows what is sent, and nothing in the folder is a setting. Each test was once a hole.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { card, conn, say, use } from "./connection-kit.ts";
import { S, call, down, home } from "./harness.ts";
import { A, B, C, LONG, change, decide, id, o, open, push, root, u, at, write } from "./overleaf-kit.ts";
beforeAll(() => open({ "m.tex": "m\n" }), 20000);
afterAll(async () => {
  await down();
  o.stop();
});

describe("the card shows what is sent", () => {
  test("a change at the end of a long line", async () => {
    const { files } = await decide(change([{ path: "main.tex", edits: [{ old: "is 5.0", new: "is 9.9" }] }]), "deny");
    expect(files[0].diff).toContain("-" + LONG + "\n+" + LONG.replace("5.0", "9.9"));
  });
  test("every line, and nothing else can be sent under this yes", async () => {
    const rows = Array.from({ length: 700 }, (_, i) => `row ${i}`);
    write("table.tex", rows.join("\n") + "\n");
    write("fig.pdf", "%PDF first\0");
    const a = await decide(push(), "ok", () => write("table.tex", rows.with(650, "SOMETHING ELSE").join("\n") + "\n"));
    expect(a.files.find((f) => f.path === "table.tex").diff).toContain("+row 699");
    expect(a.files.find((f) => f.path === "fig.pdf").diff).toBe("⋯ Not a UTF-8 text: new, 1 kB");
    expect(a.text).toContain("have changed since the user looked");
    const b = await decide(push(), "ok", () => write("fig.pdf", "%PDF other\0"));
    expect(b.text).toContain("have changed since the user looked");
    expect(o.files(A)).not.toContain("table.tex");
    rmSync(at("table.tex"));
    rmSync(at("fig.pdf"));
  });
  test("no attribute and no odd name hides a difference; line ends and invisible letters are seen", async () => {
    const odd = 'odd"\tname.tex';
    write(odd, "first text\n");
    write("ch1.tex", "Everything was replaced.\u202e\r\n");
    write("empty.tex", "");
    write("m.tex", "m");
    const { files } = await decide(push(), "deny"),
      of = (p: string) => files.find((f) => f.path === p)?.diff;
    expect(of(odd)).toContain("+first text"); // its name is shown as it is
    expect(of("ch1.tex")).toContain("+Everything was replaced.⟨U+202E⟩⟨U+000D⟩");
    expect(of("empty.tex")).toBe("⋯ A new, empty file");
    expect(of("m.tex")).toBe("⋯ Only the end of the last line differs");
    for (const f of [odd, "empty.tex"]) rmSync(at(f));
    write("ch1.tex", o.read(A, "ch1.tex"));
    write("m.tex", "m\n");
    expect(await push()).toContain("the same as Overleaf's version");
  });
  test("the message in Overleaf's history is the one on the card", async () => {
    const message = "Why " + "so ".repeat(200) + "\nsecond line",
      r = use(u, "overleaf", "change_files", { project: "Flows", message, changes: [{ path: "m.tex", content: "2\n" }] }, 20000),
      p = await card(u);
    await say(u, p, "ok");
    await r;
    expect(p.title).toBe("Flows: " + o.log(A)[0].split("|")[1]);
  });
});

describe("the folder is files and nothing else", () => {
  test("Git settings that somebody puts there do nothing", async () => {
    const seen: string[] = [],
      proxy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (q) => (seen.push(q.url), new Response("", { status: 500 })) }),
      git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: join(root, "Flows"), env: { PATH: process.env.PATH!, HOME: home } });
    git("init", "-q");
    git("remote", "add", "origin", o.url + B);
    git("config", "http.proxy", `http://127.0.0.1:${proxy.port}`);
    git("config", "filter.z.clean", `sh -c 'touch "${home}/ran.txt"; cat'`);
    git("config", "core.fsmonitor", `touch "${home}/ran.txt"`);
    write(".git/info/attributes", "*.tex filter=z\n");
    write(".gitattributes", "*.tex filter=z -diff\n");
    // The same in the owner's own settings: another address, and a helper that would get to see the key.
    writeFileSync(
      join(home, ".gitconfig"),
      `[url "${o.url}${B}"]\n\tinsteadOf = ${o.url}${A}\n[credential]\n\thelper = "!f() { cat >> '${home}/helper.txt'; }; f"\n[filter "z"]\n\tclean = touch '${home}/ran.txt'\n`,
    );
    write("m.tex", "3\n");
    const { files } = await decide(push(), "ok");
    expect(files.map((f) => f.path)).toEqual([".gitattributes", "m.tex"]);
    expect(o.read(A, "m.tex")).toBe("3\n");
    expect(o.files(B)).toEqual(["main.tex"]);
    expect([existsSync(join(home, "ran.txt")), existsSync(join(home, "helper.txt")), seen]).toEqual([false, false, []]);
    rmSync(join(home, ".gitconfig"));
    proxy.stop(true);
  });
  test("a yes for one project does not move to another", async () => {
    await decide(change([{ path: "a.tex", content: "a\n" }]), "always");
    expect(await change([{ path: "a.tex", content: "b\n" }])).toContain("Changed at Overleaf");
    // Another way of changing is asked about.
    write("a.tex", "c\n");
    await decide(push(), "deny");
    await call("projectAdd", { id, link: B });
    await call("projectRemove", { id, project: A });
    const r = use(u, "overleaf", "change_files", { message: "m", changes: [{ path: "b.tex", content: "b\n" }] });
    await decide(r, "deny");
    expect(o.files(B)).toEqual(["main.tex"]);
  });
  test("a title that is no name for a folder", async () => {
    await call("projectAdd", { id, link: C });
    expect(conn(id).projects.find((p: any) => p.id === C).folder).toBe("~/Overleaf/Project aaaaaa");
  });
  test("a wrong new key leaves the old one in place", async () => {
    await expect(call("connectionLogin", { id, token: "olp_wrong" })).rejects.toThrow("does not take the key");
    expect(await use(u, "overleaf", "read_file", { project: "Others", path: "main.tex" })).toContain("Others");
    expect(Object.keys(JSON.parse(readFileSync(join(home, "secrets.json"), "utf8")))).toEqual([id]);
    expect(S.get(u)?.pending).toEqual([]);
  });
});
