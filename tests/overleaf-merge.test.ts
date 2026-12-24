// The review of Overleaf: nobody's work is lost. Each test was once a hole.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { use } from "./connection-kit.ts";
import { down } from "./harness.ts";
import { A, at, change, decide, here, o, open, push, u, write } from "./overleaf-kit.ts";
beforeAll(() => open(), 20000);
afterAll(async () => {
  await down();
  o.stop();
});

describe("nobody's work is lost", () => {
  test("a file that is in the way does not keep the others from being updated", async () => {
    write("main.pdf", "%PDF made on this Mac\0");
    o.edit(A, { "main.pdf": "%PDF from a co-author\0", "ch1.tex": "One.\nTwo.\nA PARAGRAPH BY A CO-AUTHOR.\n" });
    write("ch2.tex", "Alpha, corrected.\n");
    const one = await decide(push(), "ok");
    expect(one.files.map((f) => f.path)).toEqual(["ch2.tex"]);
    expect(one.text).toContain("Not updated in the folder, because this Mac has its own version: main.pdf");
    expect(here("ch1.tex")).toContain("CO-AUTHOR");
    expect(here("main.pdf")).toContain("made on this Mac");
    write("ch2.tex", "Alpha, corrected twice.\n");
    const two = await decide(push(), "ok");
    expect(two.files.map((f) => f.path)).toEqual(["ch2.tex"]);
    expect(o.read(A, "ch1.tex")).toContain("CO-AUTHOR");
    expect(o.read(A, "main.pdf")).toContain("co-author");
    rmSync(at("main.pdf"));
  });
  test("what could not be written here is not undone at Overleaf", async () => {
    o.edit(A, { "locked/a.tex": "a\n", "locked/b.tex": "b\n" });
    await decide(change([{ path: "l.tex", content: "l\n" }]), "ok");
    chmodSync(at("locked"), 0o500);
    o.edit(A, { "locked/a.tex": "a, BY A CO-AUTHOR\n", "ch1.tex": "One.\nTwo.\nAND THIS.\n" });
    o.move(A, "locked/b.tex", "c.tex");
    expect((await decide(change([{ path: "l.tex", content: "2\n" }]), "ok")).text).toContain("Not updated in the folder");
    expect([here("locked/a.tex"), here("ch1.tex"), here("c.tex")]).toEqual(["a\n", "One.\nTwo.\nAND THIS.\n", "b\n"]);
    expect(await push()).toContain("the same as Overleaf's version"); // nothing of it is this Mac's wish
    chmodSync(at("locked"), 0o700);
    await decide(change([{ path: "l.tex", content: "3\n" }]), "ok");
    expect(here("locked/a.tex")).toContain("CO-AUTHOR");
    expect(existsSync(at("locked/b.tex"))).toBe(false);
    expect(await push()).toContain("the same as Overleaf's version");
  });
  test("a file that is ignored here is not overwritten by one of the same name", async () => {
    write("results.out", "three days of simulation\n"); // *.out is what LaTeX makes
    o.edit(A, { "results.out": "x\n", "sub/new.tex": "New\n" });
    await decide(change([{ path: "n.tex", content: "n\n" }]), "ok");
    expect([here("results.out"), here("sub/new.tex"), here("n.tex")]).toEqual(["three days of simulation\n", "New\n", "n\n"]);
    rmSync(at("results.out"));
  });
  test("both change the same file in different places, also while the card is open", async () => {
    o.edit(A, { "ch1.tex": "One.\nTwo.\nThree.\nFour.\nFive.\nSix.\nSeven.\n" });
    await use(u, "overleaf", "change_files", { project: "Flows", message: "m", changes: [{ path: "none", delete: true }] }); // fetches
    write("ch1.tex", here("ch1.tex").replace("One.", "1."));
    o.edit(A, { "ch1.tex": "One.\nTwo.\nThree.\nFour.\nFive.\nSix.\n7.\n" });
    expect((await decide(push(), "ok")).text).toContain("Sent to Overleaf: ch1.tex");
    expect(o.read(A, "ch1.tex")).toBe("1.\nTwo.\nThree.\nFour.\nFive.\nSix.\n7.\n");
    expect(here("ch1.tex")).toBe(o.read(A, "ch1.tex"));
  });
  test("a conflict can be solved the way the message says", async () => {
    o.edit(A, { "ch2.tex": "Theirs.\n" });
    write("ch2.tex", "Ours.\n");
    expect(await push()).toContain("in the same places: ch2.tex. Read Overleaf's version");
    await decide(change([{ path: "ch2.tex", content: "Ours and theirs.\n" }]), "ok");
    expect(here("ch2.tex")).toBe("Ours.\n");
    write("ch2.tex", "Ours and theirs.\n");
    expect(await push()).toContain("the same as Overleaf's version");
  });
});
