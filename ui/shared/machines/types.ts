// The owner's computers as Baton sees them. Shared with the interface; no runtime imports here.
export type Kind = "mac" | "windows" | "linux" | "slurm";
/** How to reach a machine. Everything goes through the owner's own SSH setup; Baton stores no address, name or key. */
export interface Place {
  id: string;
  name: string;
  kind: Kind;
  /** SSH aliases, tried in order. None: this Mac. */ ssh?: string[];
  /** Uses only a connection that the owner has opened (one-time password), never a login of its own. "%r" is the user name. */ socket?: string;
  /** Command with which the owner opens that connection, shown in Terminal. */ login?: string;
  /** Paths and job names that stay closed, for example results that must not be seen before they are scored. */ closed?: string[];
  /** Folder with one state file per job (Windows PC). */ jobs?: string;
  /** Linux systems inside Windows that may be opened in a terminal. */ wsl?: string[];
  /** How to show the screen. */ screen?: { kind: "moonlight" | "rdp" | "vnc"; app?: string };
  /** Where browsing starts. */ home?: string;
  builtin?: boolean;
}
export interface Job {
  id: string;
  name: string;
  state: "running" | "waiting" | "done" | "failed" | "cancelled";
  /** Partition, node or reason. */ where?: string;
  /** Seconds. */ elapsed?: number;
  limit?: number;
  end?: number;
  gpus?: string;
  cpus?: number;
  mem?: string;
  /** Results must not be looked at. */ closed?: boolean;
}
export interface Machine {
  id: string;
  name: string;
  kind: Kind;
  /** on: reached. off: not reachable. locked: waits for the owner's login. */ state: "on" | "off" | "locked" | "new";
  why?: string;
  at: number;
  busy?: boolean;
  os?: string;
  uptime?: number;
  cpu?: { load: number; cores: number };
  mem?: { used: number; total: number };
  gpus?: { name: string; load?: number; used?: number; total?: number; temp?: number; watts?: number }[];
  disks?: { name: string; free: number; total: number }[];
  battery?: { pct: number; plugged: boolean };
  jobs?: Job[];
  /** Cluster partitions with the nodes that are free or shared. */ parts?: {
    name: string;
    nodes: number;
    free: number;
    mixed: number;
    gpu?: string;
  }[];
  tmux?: { name: string; attached: boolean }[];
  can: { shells: { id: string; label: string }[]; screen?: boolean; files: boolean; cancel?: boolean; login?: boolean; builtin?: boolean };
}
export interface Entry {
  name: string;
  dir: boolean;
  size: number;
  at: number;
  closed?: boolean;
}
