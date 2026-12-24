// What is asked of each kind of machine, and how the answers are read. Every question only reads.
import { b64 } from "./ssh.ts";
import type { Entry, Job, Kind, Machine, Place } from "./types.ts";

const KB = 1024;
const num = (s: string | undefined) => (s == null || s.trim() === "" || Number.isNaN(+s) ? undefined : +s);
/** "@name" lines split an answer into parts. */
export function parts(out: string): Record<string, string[]> {
  const r: Record<string, string[]> = {};
  let k = "";
  for (const l of out.split("\n")) {
    if (/^@\w+$/.test(l.trim())) r[(k = l.trim().slice(1))] = [];
    else if (k && l.trim()) r[k].push(l.trimEnd());
  }
  return r;
}
/** Does this path or name belong to what must stay closed? */
export const isClosed = (p: Pick<Place, "closed">, ...what: (string | undefined)[]) =>
  (p.closed || []).some((c) => what.some((w) => w && plainly(w).includes(plainly(c))));
/** Letters that only look different ("ſ", full-width forms) name the same file on some systems. */
const plainly = (s: string) => s.normalize("NFKC").toLowerCase();

const DF = `echo @disk; df -kP $D 2>/dev/null | tail -n +2 | awk '{print $2"|"$4"|"$6}'`;
const GPU = `echo @gpu; command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits`;
const TMUX = `echo @tmux; command -v tmux >/dev/null 2>&1 && tmux ls -F '#{session_name}|#{session_attached}' 2>/dev/null`;
export const STATUS: Record<Kind, (p: Place) => string> = {
  mac: () => `PATH=$PATH:/usr/sbin:/opt/homebrew/bin
echo @os; echo "macOS $(sw_vers -productVersion)"
echo @up; echo $(( $(date +%s) - $(sysctl -n kern.boottime | sed 's/^{ sec = \\([0-9]*\\).*/\\1/') ))
echo @cpu; echo "$(ps -A -o %cpu= | awk '{s+=$1} END {print s}')|$(sysctl -n hw.ncpu)"
echo @mem; sysctl -n hw.memsize; vm_stat | awk '/page size/ {p=$8} /Anonymous pages/ {a=$3} /Pages wired/ {w=$4} /occupied by compressor/ {c=$5} END {print (a+w+c)*p}'
D=/System/Volumes/Data; ${DF}
echo @bat; pmset -g batt | tr '\\n' ' '
${TMUX}
exit 0
`,
  linux: () => `echo @os; (. /etc/os-release; echo "$PRETTY_NAME")
echo @up; cut -d. -f1 /proc/uptime
echo @cpu; echo "$(awk '{print $1*100}' /proc/loadavg)|$(nproc)"
echo @mem; awk '/^MemTotal/ {t=$2} /^MemAvailable/ {a=$2} END {if (t && a) {printf "%.0f\\n%.0f\\n", t*1024, (t-a)*1024}}' /proc/meminfo
D="/ /home"; ${DF} | sort -u
echo @bat; for b in /sys/class/power_supply/BAT*; do [ -r "$b/capacity" ] && echo "$(cat "$b/capacity")% $(cat "$b/status")"; done
${GPU}
for g in /sys/class/drm/card*/device; do [ -r "$g/gpu_busy_percent" ] && echo "Graphics, $(cat "$g/gpu_busy_percent"), , , , "; done
${TMUX}
exit 0
`,
  windows: (p) => `$ProgressPreference='SilentlyContinue';$ErrorActionPreference='SilentlyContinue'
$o=Get-CimInstance Win32_OperatingSystem
$c=Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
$r=@{os=$o.Caption;up=[int]((Get-Date)-$o.LastBootUpTime).TotalSeconds;cores=[Environment]::ProcessorCount;cpu=$c.PercentProcessorTime;memT=[long]$o.TotalVisibleMemorySize;memF=[long]$o.FreePhysicalMemory}
$r.disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3'|%{@{n=$_.DeviceID;f=$_.FreeSpace;t=$_.Size}})
$r.gpu=@(nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits|%{"$_"})
${
  p.jobs
    ? `$d=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(p.jobs)}'))
$r.jobs=@(Get-ChildItem (Join-Path $d '*.json')|sort LastWriteTime -Descending|select -First 12|%{[IO.File]::ReadAllText($_.FullName)})`
    : ""
}
$r|ConvertTo-Json -Depth 4 -Compress
`,
  slurm: () => `echo @jobs; squeue -h -u "$USER" -o '%i|%j|%T|%P|%M|%l|%C|%m|%b|%R|%Z' || { echo @failed; exit 0; }
echo @recent; sacct -X -n -P -S now-2days -o JobID,JobName,State,Elapsed,End,Partition,WorkDir
echo @parts; sinfo -h -o '%P|%a|%D|%T|%G'
D="$HOME"; ${DF}
exit 0
`,
};
/** Slurm times: 1-02:03:04, 02:03:04, 03:04. */
export function seconds(t: string | undefined): number | undefined {
  const m = t?.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)/);
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + +m[3] * 60 + +m[4] : undefined;
}
const STATES: [RegExp, Job["state"]][] = [
  [/^(RUNNING|COMPLETING|CONFIGURING|STAGE_OUT)/, "running"],
  [/^(PENDING|REQUEUED|SUSPENDED|RESV|PREEMPTED)/, "waiting"],
  [/^COMPLETED/, "done"],
  [/^CANCELLED/, "cancelled"],
];
const state = (s: string): Job["state"] => STATES.find(([r]) => r.test(s))?.[1] || "failed";
/** In the accounting PREEMPTED is an end; in the queue such a job starts again. */
const ended = (s: string): Job["state"] => (/^PREEMPTED/.test(s) ? "failed" : state(s));
const gres = (s: string | undefined) => {
  const m = s?.match(/gpu(?::([\w-]+))?:(\d+)/);
  return m ? `${m[2]}× ${(m[1] || "GPU").toUpperCase()}` : undefined;
};
function gpus(l: string[] = []): Machine["gpus"] {
  const r = l
    .map((x) => x.split(",").map((y) => y.trim()))
    .filter((x) => x[0])
    .map(([name, load, used, total, temp, watts]) => ({
      name: name.replace(/^NVIDIA (GeForce )?/, ""),
      load: num(load),
      used: num(used) && num(used)! * KB * KB,
      total: num(total) && num(total)! * KB * KB,
      temp: num(temp),
      watts: num(watts),
    }));
  return r.length ? r : undefined;
}
const disks = (l: string[] = []) =>
  l.map((x) => x.split("|")).map(([t, f, n]) => ({ name: n === "/System/Volumes/Data" ? "Disk" : n, free: +f * KB, total: +t * KB }));
/** Reads the answer to STATUS. Unknown or missing parts are left out, never guessed. */
export function read(p: Place, out: string): Partial<Machine> {
  if (p.kind === "windows") {
    const j = JSON.parse(out.slice(out.indexOf("{")));
    return {
      os: String(j.os || "Windows").replace("Microsoft ", ""),
      uptime: j.up,
      cpu: j.cores ? { load: (j.cpu || 0) / 100, cores: j.cores } : undefined,
      mem: j.memT ? { total: j.memT * KB, used: (j.memT - j.memF) * KB } : undefined,
      gpus: gpus(j.gpu),
      disks: (j.disks || []).map((d: any) => ({ name: d.n, free: +d.f, total: +d.t })),
      jobs: p.jobs ? (j.jobs || []).map((s: string) => runner(p, s, Date.now() - (j.up || 0) * 1000)).filter(Boolean) : undefined,
    };
  }
  const x = parts(out);
  if (p.kind === "slurm") {
    if (x.failed) throw new Error("The cluster did not list its jobs");
    const jobs: Job[] = (x.jobs || []).map((l) => {
      const [id, name, st, part, el, lim, cpus, mem, gr, where, dir] = l.split("|"),
        closed = isClosed(p, name, dir) || undefined;
      return {
        id,
        name,
        state: state(st),
        where: st === "PENDING" ? where.replace(/[()]/g, "") : part,
        elapsed: seconds(el),
        limit: seconds(lim),
        cpus: num(cpus),
        mem,
        gpus: gres(gr),
        closed,
      };
    });
    const have = new Set(jobs.map((j) => j.id));
    for (const l of (x.recent || []).reverse()) {
      const [id, name, st, el, end, part, dir] = l.split("|");
      if (have.has(id) || /^(RUNNING|PENDING)/.test(st) || jobs.length >= 60) continue;
      jobs.push({
        id,
        name,
        state: ended(st),
        where: part,
        elapsed: seconds(el),
        end: Date.parse(end) || undefined,
        closed: isClosed(p, name, dir) || undefined,
      });
    }
    const m = new Map<string, NonNullable<Machine["parts"]>[number]>();
    for (const l of x.parts || []) {
      const [name, up, n, st, g] = l.split("|"),
        key = name.replace(/\*$/, "");
      if (up !== "up" || /-k$/.test(key)) continue; // the "-k" twins are the same nodes
      const q = m.get(key) || { name: key, nodes: 0, free: 0, mixed: 0, gpu: g.match(/gpu:([\w-]+)/)?.[1]?.toUpperCase() };
      q.nodes += +n;
      if (/^idle/.test(st)) q.free += +n;
      if (/^mix/.test(st)) q.mixed += +n;
      m.set(key, q);
    }
    return { jobs, parts: [...m.values()], disks: disks(x.disk).map((d) => ({ ...d, name: "Home" })) };
  }
  const [load, cores] = (x.cpu?.[0] || "").split("|"),
    bat = x.bat?.join(" ").match(/(\d+)%/),
    [total, used] = x.mem || [];
  return {
    os: x.os?.[0],
    uptime: num(x.up?.[0]),
    cpu: num(cores) ? { load: Math.min(1, (num(load) || 0) / 100 / +cores), cores: +cores } : undefined,
    mem: num(total) ? { total: +total, used: Math.min(+total, num(used) || 0) } : undefined,
    gpus: gpus(x.gpu),
    disks: disks(x.disk),
    battery: bat ? { pct: +bat[1], plugged: !/discharging|Battery Power/i.test(x.bat!.join(" ")) } : undefined,
    tmux: x.tmux?.map((l) => l.split("|")).map(([name, a]) => ({ name, attached: +a > 0 })),
  };
}
/** One state file of the owner's job runner on the Windows PC. */
function runner(p: Place, s: string, boot: number): Job | null {
  try {
    const j = JSON.parse(s.replace(/^\uFEFF/, "")),
      st = String(j.state || "").toLowerCase(),
      t = (v: any) => (typeof v === "number" ? v * (v < 1e11 ? 1000 : 1) : Date.parse(v) || undefined),
      a = t(j.start),
      z = t(j.end);
    const name = String(j.job || "job"),
      // A job that "runs" since before the last restart was ended by it.
      cut = /run/.test(st) && !!a && a < boot;
    return {
      id: name,
      name,
      state: cut
        ? "failed"
        : /run/.test(st)
          ? "running"
          : /queue|wait|pend/.test(st)
            ? "waiting"
            : /cancel/.test(st)
              ? "cancelled"
              : j.rc
                ? "failed"
                : /done|ok|finish|complete/.test(st) || j.rc === 0
                  ? "done"
                  : "failed",
      where: cut ? "Interrupted by a restart" : undefined,
      elapsed: a && !cut ? Math.round(((z || Date.now()) - a) / 1000) : undefined,
      end: z,
      closed: isClosed(p, name) || undefined,
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- files
/** Refuses on the machine itself: what is closed is not even sent. Links are followed first, so none leads around it. */
const guard = (p: Place, v: string) =>
  (p.closed || [])
    .map(
      (c) => `case "$(printf %s "$${v}" | tr A-Z a-z)" in *${c.toLowerCase().replace(/[^a-z0-9._-]/g, "")}*) echo @closed; exit 0;; esac`,
    )
    .join("\n");
const HOMEWARD = `case "$P" in "~") P=$HOME;; "~/"*) P=$HOME/\${P#"~/"};; esac`;
const ps1 = (path: string) =>
  `trap{'@missing';exit 0};$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(path)}'));if($p -eq '~'){$p=$env:USERPROFILE};[Console]::OutputEncoding=[Text.Encoding]::UTF8\n`;
/** Follows the links of the item and of every folder above it. */
const ps1links =
  "function L($x,$n){$o=@();while($x){$o+=$x.FullName;if($x.Target -and $n -lt 5){foreach($g in @($x.Target)){$o+=[string]$g;$y=Get-Item -LiteralPath ([string]$g) -Force -ErrorAction SilentlyContinue;if($y){$o+=L $y ($n+1)}}};if($x.Parent){$x=$x.Parent}elseif($x.Directory){$x=$x.Directory}else{$x=$null}};$o -join '|'}\n";
const ps1guard = (p: Place, v: string) =>
  (p.closed || [])
    .map((c) => `if($${v}.ToLower().Contains('${c.toLowerCase().replace(/[^a-z0-9._-]/g, "")}')){'@closed';exit 0}`)
    .join("\n");
export const LIST = (p: Place, path: string) =>
  p.kind === "windows"
    ? `${ps1(path)}if($p -eq ''){'@path';'';'@list';Get-PSDrive -PSProvider FileSystem|?{$_.Used -gt 0}|%{"d|0|0|$($_.Name):\\"};exit 0}
${ps1links}$i=Get-Item -LiteralPath $p -Force;$t=L $i 0
${ps1guard(p, "t")}
'@path';$i.FullName;'@list'
Get-ChildItem -LiteralPath $p -Force|select -First 800|%{"$(if($_.PSIsContainer){'d'}else{'f'})|$($_.Length)|$([DateTimeOffset]$_.LastWriteTimeUtc|%{$_.ToUnixTimeSeconds()})|$($_.Name)"}
`
    : `P=$(printf %s '${b64(path)}' | base64 -d)
${HOMEWARD}
cd -- "$P" 2>/dev/null || { echo @missing; exit 0; }
R=$(pwd -P)
${guard(p, "R")}
echo @path; printf '%s\\n' "$R"; echo @list
perl -e 'opendir D,"."; my $n=0; for (sort readdir D) { next if /^\\.\\.?$/ || /\\n/; my @s=stat $_; printf "%s|%d|%d|%s\\n", (-d _ ? "d":"f"), $s[7]||0, $s[9]||0, $_; last if ++$n>=800 }'
exit 0
`;
export function list(p: Place, out: string): { path: string; entries: Entry[] } | "closed" | "missing" {
  if (/^@closed/m.test(out)) return "closed";
  const x = parts(out);
  if (x.missing || !x.list) return "missing";
  const entries = x.list
    .map((l) => l.match(/^([df])\|(\d*)\|(\d+)\|(.+)$/))
    .filter(Boolean)
    .map((m) => ({
      dir: m![1] === "d",
      size: +m![2] || 0,
      at: +m![3] * 1000,
      name: m![4].trimEnd(),
      closed: isClosed(p, m![4]) || undefined,
    }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, "en", { numeric: true }));
  return { path: x.path?.[0] || "", entries };
}
export const PEEK = 200_000;
/** The beginning of a file, or a whole picture. */
export const FILE = (p: Place, path: string, max: number) =>
  p.kind === "windows"
    ? `${ps1(path)}${ps1links}$i=Get-Item -LiteralPath $p -Force;$t=L $i 0
${ps1guard(p, "t")}
$s=[IO.File]::Open($p,'Open','Read','ReadWrite');$b=New-Object byte[] ([Math]::Min($s.Length,${max}));$n=$s.Read($b,0,$b.Length);$s.Close()
'@size';$i.Length;'@data';[Convert]::ToBase64String($b,0,$n)
`
    : `P=$(printf %s '${b64(path)}' | base64 -d)
${HOMEWARD}
R=$(perl -MCwd=realpath -e 'print realpath($ARGV[0])' "$P")
[ -f "$R" ] && [ -r "$R" ] || { echo @missing; exit 0; }
${guard(p, "R")}
echo @size; wc -c < "$R"; echo @data; head -c ${max} "$R" | base64 | tr -d '\\n'; echo
exit 0
`;
export function file(out: string): { size: number; bytes: Buffer } | "closed" | "missing" {
  if (/^@closed/m.test(out)) return "closed";
  const x = parts(out);
  return x.size ? { size: +x.size[0], bytes: Buffer.from((x.data || []).join(""), "base64") } : "missing";
}

// ---------------------------------------------------------------- cluster jobs
export const JOBID = /^\d{1,12}(_\d{1,6})?$/;
/** How jobs ended that are no longer in the queue: one state per line. */
export const ENDED = (id: string) => `echo @states; sacct -X -n -P -j ${id} -o State\nexit 0\n`;
/** null while the accounting knows no end, or not all of them for a group of jobs. */
export function outcome(out: string): "done" | "failed" | "cancelled" | null {
  const l = (parts(out).states || []).map((x) => ended(x.trim()));
  if (!l.length || l.some((x) => x === "running" || x === "waiting")) return null;
  return l.includes("failed") ? "failed" : l.includes("cancelled") ? "cancelled" : "done";
}
export const JOB = (id: string) => `echo @job; scontrol show job ${id} 2>/dev/null | tr ' ' '\\n'
echo @acct; sacct -j ${id} -X -n -P -o State,ExitCode,Elapsed,Start,End,AllocTRES%80,NodeList,WorkDir
exit 0
`;
export function job(p: Place, out: string) {
  const x = parts(out),
    k = Object.fromEntries((x.job || []).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1)])),
    a = (x.acct?.[0] || "").split("|");
  return {
    closed: isClosed(p, out), // the whole record: names may contain spaces, and other fields name folders too
    log: !!k.StdOut,
    facts: (
      [
        ["State", (k.JobState || a[0] || "").toLowerCase()],
        ["Reason", k.Reason && k.Reason !== "None" ? k.Reason : ""],
        ["Exit code", k.JobState && !/COMPLETED|FAILED|TIMEOUT|CANCELLED/.test(k.JobState) ? "" : a[1]],
        ["Node", k.NodeList && k.NodeList !== "(null)" ? k.NodeList : a[6]],
        [
          "Resources",
          (k.TRES || a[5] || "")
            .replace(/billing=\d+,?|node=\d+,?/g, "")
            .replace(/gres\/gpu(:[\w-]+)?=/g, "gpu=")
            .replace(/,/g, ", "),
        ],
        ["Started", k.StartTime && k.StartTime !== "Unknown" ? k.StartTime.replace("T", " ") : a[3]?.replace("T", " ")],
        ["Ends", k.JobState === "RUNNING" ? k.EndTime?.replace("T", " ") : ""],
        ["Folder", k.WorkDir || a[7]],
      ] as [string, string | undefined][]
    ).filter((f): f is [string, string] => !!f[1]),
  };
}
/** The end of a job's output. The place of the file is looked up on the machine and checked there. */
export const LOG = (p: Place, id: string) => `J=$(scontrol show job ${id} 2>/dev/null | tr ' ' '\\n')
F=$(printf '%s\\n' "$J" | sed -n 's/^StdOut=//p')
${guard(p, "J")}
R=$(perl -MCwd=realpath -e 'print realpath($ARGV[0])' "$F")
${guard(p, "R")}
[ -n "$F" ] && [ -r "$R" ] || { echo @missing; exit 0; }
echo @size; wc -c < "$R"; echo @data; tail -c 40000 "$R" | base64 | tr -d '\\n'; echo
exit 0
`;
export const CANCEL = (p: Place, id: string) => `J=$(scontrol show job ${id} 2>/dev/null | tr ' ' '\\n')
${guard(p, "J")}
scancel ${id} && echo @cancelled
exit 0
`;
