// Overleaf's Git access, scripted: a real Git server on this Mac that wants the right key.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function startOverleaf(key: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "baton-overleaf-"))),
    env = {
      PATH: process.env.PATH!,
      HOME: root,
      GIT_AUTHOR_NAME: "Co",
      GIT_AUTHOR_EMAIL: "co@example.org",
      GIT_COMMITTER_NAME: "Co",
      GIT_COMMITTER_EMAIL: "co@example.org",
    },
    git = (cwd: string, ...a: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "core.quotePath=false", ...a], { cwd, env });
      if (r.exitCode) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout.toString();
    },
    asked: string[] = [];
  const srv = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url),
        given = req.headers.get("authorization");
      asked.push(given ? "with key" : "without");
      if (given !== `Basic ${Buffer.from(`git:${key}`).toString("base64")}`)
        return new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="Git"' } });
      const p = Bun.spawn(["git", "http-backend"], {
        env: {
          ...env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: u.pathname,
          QUERY_STRING: u.search.slice(1),
          REQUEST_METHOD: req.method,
          CONTENT_TYPE: req.headers.get("content-type") || "",
          HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") || "",
          GIT_PROTOCOL: req.headers.get("git-protocol") || "",
          REMOTE_USER: "git",
        },
        stdin: new Uint8Array(await req.arrayBuffer()),
        stdout: "pipe",
        stderr: "ignore",
      });
      const b = Buffer.from(await new Response(p.stdout).arrayBuffer()),
        i = b.indexOf("\r\n\r\n"),
        h = new Headers();
      let status = 200;
      for (const l of b.subarray(0, i).toString().split("\r\n")) {
        const [k, v] = l.split(/: (.*)/s);
        k.toLowerCase() === "status" ? (status = +v.slice(0, 3)) : h.set(k, v);
      }
      return new Response(b.subarray(i + 4), { status, headers: h });
    },
  });
  const work = (id: string) => join(root, "co", id),
    put = (dir: string, files: Record<string, string>) => {
      for (const [p, t] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, p)), { recursive: true });
        writeFileSync(join(dir, p), t);
      }
    };
  return {
    url: `http://127.0.0.1:${srv.port}/`,
    asked,
    project(id: string, files: Record<string, string>) {
      git(root, "init", "--quiet", "--bare", "-b", "master", id);
      git(join(root, id), "config", "http.receivepack", "true");
      git(root, "clone", "--quiet", join(root, id), work(id));
      put(work(id), files);
      git(work(id), "add", "-A");
      git(work(id), "commit", "--quiet", "-m", "start");
      git(work(id), "push", "--quiet", "origin", "HEAD:master");
    },
    /** A co-author changes something in the browser. */
    edit(id: string, files: Record<string, string>) {
      git(work(id), "pull", "--quiet", "--rebase");
      put(work(id), files);
      git(work(id), "add", "-A");
      git(work(id), "commit", "--quiet", "-m", "co-author");
      git(work(id), "push", "--quiet", "origin", "HEAD:master");
    },
    /** A co-author gives a file another name, and with `text` another content. */
    move(id: string, from: string, to: string, text?: string) {
      git(work(id), "pull", "--quiet", "--rebase");
      git(work(id), "mv", from, to);
      if (text !== undefined) writeFileSync(join(work(id), to), text);
      git(work(id), "commit", "--quiet", "-am", "co-author");
      git(work(id), "push", "--quiet", "origin", "HEAD:master");
    },
    /** Adds or removes a second name for the same content, which a Mac cannot tell from the first. Without files, because this is a Mac. */
    twin(id: string, path: string, name: string, there: boolean) {
      const at = join(root, id),
        list = git(at, "ls-tree", "master")
          .split("\n")
          .filter((l) => l && l.split("\t")[1] !== name),
        same = list.find((l) => l.split("\t")[1] === path)!,
        tree = Bun.spawnSync(["git", "mktree"], {
          cwd: at,
          env,
          stdin: new TextEncoder().encode([...list, ...(there ? [same.split("\t")[0] + "\t" + name] : [])].join("\n") + "\n"),
        })
          .stdout.toString()
          .trim();
      git(at, "update-ref", "refs/heads/master", git(at, "commit-tree", tree, "-p", "master", "-m", "co-author").trim());
    },
    read: (id: string, path: string) => git(join(root, id), "show", `master:${path}`),
    files: (id: string) => git(join(root, id), "ls-tree", "-r", "--name-only", "master").trim().split("\n"),
    log: (id: string) => git(join(root, id), "log", "--format=%an|%s", "master").trim().split("\n"),
    stop() {
      srv.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}
