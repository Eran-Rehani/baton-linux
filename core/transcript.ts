import type { Item } from "./types.ts";
/** Ordered, id-addressed items of one session. Everything that changes a transcript goes through upsert(). */
export class Transcript {
  /** Set when a sync changed the order of existing items; readers have to reload. */ moved = false;
  items: Item[] = [];
  private pos = new Map<string, number>();
  upsert(list: Item[]): Item[] {
    const changed: Item[] = [];
    for (const it of list) {
      const p = this.pos.get(it.id);
      if (p === undefined) {
        this.pos.set(it.id, this.items.length);
        this.items.push(it);
        changed.push(it);
      } else {
        const old = this.items[p];
        if ((it as any).partial && !(old as any).partial) continue; // a late delta never overwrites the finished block
        if (Bun.deepEquals(old, it)) continue;
        this.items[p] = it;
        changed.push(it);
      }
    }
    return changed;
  }
  get(id: string) {
    const p = this.pos.get(id);
    return p === undefined ? undefined : this.items[p];
  }
  remove(id: string) {
    const p = this.pos.get(id);
    if (p === undefined) return false;
    this.items.splice(p, 1);
    this.pos.clear();
    this.items.forEach((x, i) => this.pos.set(x.id, i));
    return true;
  }
  replace(list: Item[]) {
    this.items = [];
    this.pos.clear();
    this.upsert(list);
  }
  /** Bring data up to date from the underlying store. Returns changed items. */
  async sync(): Promise<Item[]> {
    return [];
  }
}
