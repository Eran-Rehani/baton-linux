// Overleaf and the names of files: a Mac, Git and Overleaf do not agree on when two of them are the same.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { down } from "./harness.ts";
import { A, at, change, decide, here, o, open, push, root, write } from "./overleaf-kit.ts";
beforeAll(() => open(), 20000);
afterAll(async () => {
  await down();
  o.stop();
});

test.skipIf(process.platform !== "darwin")("a name that changes only its case is the same file on a Mac, and stays", async () => {
  const names = () => readdirSync(root + "/Flows").filter((f) => /^case/i.test(f));
  o.edit(A, { "case1.tex": "one\n", "case2.tex": "two\n" });
  await decide(change([{ path: "x1.tex", content: "x\n" }]), "ok");
  o.move(A, "case1.tex", "Case1.tex");
  o.move(A, "case2.tex", "CASE2.tex", "two, changed\n");
  await decide(change([{ path: "x1.tex", content: "y\n" }]), "ok");
  expect(names().sort()).toEqual(["CASE2.tex", "Case1.tex"]);
  expect([here("Case1.tex"), here("CASE2.tex")]).toEqual(["one\n", "two, changed\n"]);
  expect(await push()).toContain("the same as Overleaf's version");
  // Two names at Overleaf that are one here: when the second goes, the file stays.
  o.twin(A, "Case1.tex", "CASE1.tex", true);
  expect(o.files(A)).toContain("CASE1.tex");
  await decide(change([{ path: "x1.tex", content: "y2\n" }]), "ok");
  o.twin(A, "Case1.tex", "CASE1.tex", false);
  await decide(change([{ path: "x1.tex", content: "y3\n" }]), "ok");
  expect(here("Case1.tex")).toBe("one\n");
  expect(await push()).toContain("the same as Overleaf's version");
  // With a change of this Mac in it, nothing is touched.
  write("Case1.tex", "one, mine\n");
  o.move(A, "Case1.tex", "case1.tex");
  await decide(change([{ path: "x1.tex", content: "z\n" }]), "ok");
  expect(here("case1.tex")).toBe("one, mine\n");
  write("Case1.tex", "one\n");
});
test.skipIf(process.platform !== "darwin")("deleted, renamed and accented files, and links", async () => {
  o.edit(A, { "n.tex": "n\n" });
  await decide(change([{ path: "m0.tex", content: "0\n" }]), "ok");
  write("fig/é.tex".normalize("NFD"), "accent\n");
  symlinkSync("/etc/hosts", at("hosts.tex"));
  renameSync(at("n.tex"), at("m.tex"));
  const { files, text } = await decide(push(), "ok");
  expect(files.map((f) => f.path)).toEqual(["fig/é.tex", "m.tex", "n.tex"].map((x) => x.normalize("NFC")));
  expect(files[2].diff).toContain("⋯ Removes the file");
  expect(text).toContain("Not sent (links, and folders with a Git of their own): hosts.tex");
  expect(o.files(A)).not.toContain("hosts.tex");
  rmSync(at("hosts.tex"));
  o.edit(A, { ["fig/é.tex".normalize("NFC")]: "accent 2\n" });
  await decide(change([{ path: "m0.tex", content: "m\n" }]), "ok");
  expect(here("fig/é.tex")).toBe("accent 2\n");
  expect(await push()).toContain("the same as Overleaf's version"); // one file, not two
});
