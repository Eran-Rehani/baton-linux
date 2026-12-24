// Plays the owner's machines: a cluster behind an open connection, a Windows PC on its second address, a handheld, and a closed study.
// Scripts that Baton sends are really executed, in a separate folder of the synthetic home; only the cluster commands are canned.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SECRET = "chi2 = 1.07 verdict confirmed";
export function fakeSsh(home: string) {
  const at = (...p: string[]) => join(home, ...p),
    remote = at("remote"),
    bin = at("cluster-bin"),
    exe = (p: string, s: string) => writeFileSync(p, s, { mode: 0o755 });
  for (const d of [
    at(".ssh"),
    bin,
    join(remote, "runs/scan-01"),
    join(remote, "sealed-runs/out"),
    join(remote, "it's a $(folder); x"),
    join(remote, "empty"),
  ])
    mkdirSync(d, { recursive: true });
  writeFileSync(at(".ssh/config"), "Host cluster\nHost gpu-pc gpu-pc-lan\nHost handheld\nHost *\n  User someone\n");
  writeFileSync(join(remote, "runs/scan-01/slurm-101.out"), "step 1\nprogress 10%\rprogress 100%\n\x1b[32mdone\x1b[0m\n");
  writeFileSync(
    join(remote, "runs/scan-01/plot.png"),
    Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
  );
  writeFileSync(join(remote, "runs/fields.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  writeFileSync(join(remote, "runs/עברית קובץ.txt"), "שלום\n");
  writeFileSync(join(remote, "notes.md"), "# Notes\nGrid 512, field 0.4\n");
  writeFileSync(join(remote, "sealed-runs/out/result.txt"), SECRET);
  for (const [to, from] of [
    [join(remote, "sealed-runs"), "innocent"],
    [join(remote, "sealed-runs/out/result.txt"), "innocent.txt"],
  ]) {
    rmSync(join(remote, from), { force: true });
    symlinkSync(to, join(remote, from));
  }
  writeFileSync(at("master-open"), "");
  const now = Date.now(),
    iso = (h: number) => new Date(now + h * 3600e3 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  exe(
    join(bin, "squeue"),
    `#!/bin/sh
cat <<'E'
101|parameter scan 01|RUNNING|gpu-two|3:12:40|12:00:00|8|64G|gpu:a100:1|gpu-two-04|${remote}/runs/scan-01
102|parameter scan 02|RUNNING|gpu-two|1:05:09|12:00:00|8|64G|gpu:a100:1|gpu-two-07|${remote}/runs/scan-02
103|convergence N=1024|PENDING|gpu-two|0:00|1-00:00:00|8|64G|gpu:a100:2|(Priority)|${remote}/runs/conv
104|sealed_1|RUNNING|gpu-one|5:20:00|14:00:00|2|16G|gpu:t4:1|gpu-one-02|${remote}/sealed-runs/out
E
[ -f ${JSON.stringify(at("more-jobs"))} ] && cat ${JSON.stringify(at("more-jobs"))}
exit 0
`,
  );
  exe(
    join(bin, "sacct"),
    `#!/bin/sh
case "$*" in *"-o State") for i; do [ "$l" = "-j" ] && cat ${JSON.stringify(at("state-"))}"$i" 2>/dev/null; l="$i"; done;; *"-j "*) echo "COMPLETED|0:0|01:10:00|${iso(-5)}|${iso(-4)}|cpu=8,mem=64G,gres/gpu=1|gpu-two-02|${remote}/runs/scan-00";; *) cat <<'E'
98|parameter scan 00|COMPLETED|01:10:00|${iso(-4)}|gpu-two|${remote}/runs/scan-00
99|restart test|FAILED|00:00:41|${iso(-6)}|cpu-all|${remote}/runs/restart
100|sealed_0|COMPLETED|02:00:00|${iso(-7)}|gpu-one|${remote}/sealed-runs/out
E
[ -f ${JSON.stringify(at("ended"))} ] && cat ${JSON.stringify(at("ended"))};; esac
exit 0
`,
  );
  exe(
    join(bin, "sinfo"),
    `#!/bin/sh
printf 'gpu-two|up|3|mixed|gpu:a100:4\\ngpu-two|up|2|allocated|gpu:a100:4\\ngpu-two|up|1|idle|gpu:a100:4\\ngpu-two-k|up|6|mixed|gpu:a100:4\\ngpu-one*|up|4|mixed|gpu:t4:2\\ngpu-big|up|2|allocated|gpu:v100:4\\ncpu-all|up|20|mixed|(null)\\n'
`,
  );
  exe(
    join(bin, "scontrol"),
    `#!/bin/sh
case "$3" in
101) echo "JobId=101 JobName=parameter JobState=RUNNING Reason=None ExitCode=0:0 StartTime=${iso(-3)} EndTime=${iso(9)} NodeList=gpu-two-04 TRES=cpu=8,mem=64G,node=1,billing=8,gres/gpu=1 WorkDir=${remote}/runs/scan-01 StdOut=${remote}/runs/scan-01/slurm-101.out";;
104) echo "JobId=104 JobName=sealed_1 JobState=RUNNING Reason=None WorkDir=${remote}/sealed-runs/out StdOut=${remote}/sealed-runs/out/result.txt";;
106) echo "JobId=106 JobName=scan embargo b2 JobState=RUNNING Reason=None WorkDir=${remote}/runs StdOut=${remote}/runs/scan-01/slurm-101.out";;
105) echo "JobId=105 JobName=plain JobState=RUNNING Reason=None WorkDir=${remote}/runs StdOut=${remote}/innocent.txt";;
esac
`,
  );
  exe(join(bin, "scancel"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(at("cancelled"))}\n`);
  writeFileSync(
    at("win.json"),
    JSON.stringify({
      os: "Microsoft Windows 11 Pro",
      up: 116000,
      cores: 16,
      cpu: 31,
      memT: 67108864,
      memF: 34225520,
      disks: [
        { n: "C:", f: 4.2e10, t: 1e12 },
        { n: "D:", f: 1.12e12, t: 2e12 },
      ],
      gpu: ["NVIDIA GeForce RTX 3060, 87, 9100, 12288, 68, 150.5"],
      jobs: [
        JSON.stringify({ job: "long_run_b", state: "running", start: new Date(now - 5.2 * 3600e3).toISOString() }),
        JSON.stringify({ job: "old_run", state: "running", start: new Date(now - 90 * 3600e3).toISOString() }),
        "\uFEFF" + JSON.stringify({ job: "long_run_a", state: "done", rc: 0, start: now / 1000 - 90000, end: now / 1000 - 50000 }),
        "not json",
      ],
    }),
  );
  const log = JSON.stringify(at("ssh.log"));
  exe(
    at("ssh"),
    `#!/bin/bash
check=0; alias=""; cmd=""; tty=0; path=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) case "$2" in ControlPath=*) path="$2";; esac; shift 2;;
    -O) check=1; shift 2;; -L) shift 2;; -t) tty=1; shift;; -f|-N) shift;;
    *) if [ -z "$alias" ]; then alias="$1"; else cmd="$cmd $1"; fi; shift;;
  esac
done
echo "$alias|check=$check|tty=$tty|$path|$cmd" >> ${log}
H=${JSON.stringify(home)}
if [ $check = 1 ]; then [ -f "$H/master-open" ]; exit; fi
if [ $tty = 1 ]; then echo "welcome to $alias:$cmd"; exec /bin/sh; fi
case "$alias" in
  cluster) [ -f "$H/master-open" ] || exit 255; export HOME="$H/remote" USER=someone PATH="$H/cluster-bin:$PATH"; exec bash -s;;
  gpu-pc) echo "ssh: connect to host gpu-pc port 22: No route to host" >&2; exit 255;;
  gpu-pc-lan) cat "$H/win.json";;
  handheld) [ -f "$H/handheld-on" ] || { echo "Operation timed out" >&2; exit 255; }
    S=$(cat); case "$S" in *"@up"*) printf '@os\\nExample Linux\\n@up\\n5400\\n@cpu\\n105|8\\n@mem\\n17179869184\\n12369505812\\n@disk\\n976762584|412876420|/\\n@bat\\n82%% Discharging\\n@gpu\\nGraphics, 12, , , , \\n@tmux\\nmain|1\\n';; *) export HOME="$H/remote"; printf '%s\\n' "$S" | sh -s;; esac;;
  stranger) echo "Host key verification failed." >&2; exit 255;;
  *) echo "ssh: Could not resolve hostname" >&2; exit 255;;
esac
`,
  );
  exe(at("scp"), `#!/bin/bash\nfor a; do f="$l"; l="$a"; done\ncd ${JSON.stringify(remote)}\ncp "\${f#*:}" "$l"\n`);
  return { BATON_SSH: at("ssh"), BATON_SCP: at("scp"), BATON_SSH_CONFIG: at(".ssh/config") };
}
