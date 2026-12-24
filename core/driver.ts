import type { Access, Account, AccountCaps, Img, Item, Pending, Status } from "./types.ts";
import type { Transcript } from "./transcript.ts";

/** What a live agent reports. The hub implements this once for all providers. */
export interface Sink {
  items(list: Item[]): void;
  drop(id: string): void;
  status(s: Status, text?: string): void;
  pending(list: Pending[]): void;
  info(p: {
    model?: string;
    effort?: string;
    access?: Access;
    ctxUsed?: number;
    ctxMax?: number;
    cost?: number;
    nativeId?: string;
    cwd?: string;
    title?: string;
    background?: number;
  }): void;
  caps(c: Partial<AccountCaps>): void;
  limits(l: {
    windows: { id: string; used: number; resetsAt: number | null; span: number }[];
    overage?: boolean;
    blocked?: boolean;
    resetsAt?: number | null;
  }): void;
  turnEnd(r: { error?: string; limit?: boolean; resetsAt?: number | null; cancelled?: boolean }): void;
  exit(reason: string | null): void;
}
/** Lets the process of one session reach the owner's connected accounts through Baton, and only as far as the owner allows it. */
export interface Pass {
  url: string;
  token: string;
  account: string;
  uid: string;
}
export interface DriverOpts {
  account: Account;
  cwd: string;
  model?: string;
  effort?: string;
  access?: Access;
  title?: string;
  addDirs?: string[];
  readOnly?: boolean;
  /** Existing native session to continue. */ resume?: string;
  fork?: boolean;
  newId?: string;
  accountSwitch?: boolean;
  pass?: Pass;
  transcript: Transcript;
  sink: Sink;
}
export interface Answer {
  choice: string;
  text?: string;
  answers?: Record<string, string>;
}
export interface Driver {
  start(): Promise<void>;
  send(text: string, images: Img[] | undefined, id: string): Promise<void>;
  interrupt(): Promise<void>;
  answer(id: string, a: Answer): Promise<void>;
  /** Apply settings to the running agent. Returns false when it must be restarted (resumed) to take effect. */
  configure(c: { model?: string; effort?: string; access?: Access }): Promise<boolean>;
  close(): Promise<void>;
  readonly alive: boolean;
  readonly pid?: number;
  /** Extra detail for the inspector (context breakdown). */ context?(): Promise<any>;
}
