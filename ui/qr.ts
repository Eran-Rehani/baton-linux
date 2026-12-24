// A QR code for a short address: byte mode, error correction M, versions 1 to 6 (up to 106 bytes). ISO/IEC 18004.
const EC = [0, 10, 16, 26, 18, 24, 16]; // error-correction bytes per block
const BLOCKS = [0, 1, 1, 1, 2, 2, 4];
const TOTAL = [0, 26, 44, 70, 100, 134, 172];

const EXP = new Uint8Array(512),
  LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x;
  LOG[x] = i;
  x = (x << 1) ^ (x & 128 ? 0x11d : 0);
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
function remainder(data: number[], n: number): number[] {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(g.length + 1).fill(0);
    g.forEach((c, k) => {
      next[k] ^= c;
      next[k + 1] ^= mul(c, EXP[i]);
    });
    g = next;
  }
  const r = new Array(n).fill(0);
  for (const d of data) {
    const f = d ^ r.shift()!;
    r.push(0);
    for (let k = 0; k < n; k++) r[k] ^= mul(g[k + 1], f);
  }
  return r;
}
function codewords(bytes: number[], v: number): number[] {
  const blocks = BLOCKS[v],
    room = TOTAL[v] - EC[v] * blocks,
    bits: number[] = [];
  const put = (x: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((x >> i) & 1);
  };
  put(4, 4);
  put(bytes.length, 8);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, room * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);
  // Split into blocks (the last ones may be one byte longer), then interleave.
  const short = Math.floor(room / blocks),
    long = room % blocks,
    d: number[][] = [];
  for (let b = 0, at = 0; b < blocks; b++) {
    const n = short + (b >= blocks - long ? 1 : 0);
    d.push(data.slice(at, at + n));
    at += n;
  }
  const e = d.map((x) => remainder(x, EC[v])),
    out: number[] = [];
  for (let i = 0; i <= short; i++) for (const x of d) if (i < x.length) out.push(x[i]);
  for (let i = 0; i < EC[v]; i++) for (const x of e) out.push(x[i]);
  return out;
}
const MASKS = [
  (r: number, c: number) => (r + c) % 2 === 0,
  (r: number) => r % 2 === 0,
  (_: number, c: number) => c % 3 === 0,
  (r: number, c: number) => (r + c) % 3 === 0,
  (r: number, c: number) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r: number, c: number) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r: number, c: number) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r: number, c: number) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];
function draw(v: number, words: number[], mask: number): boolean[][] {
  const n = 17 + 4 * v,
    m: (boolean | null)[][] = Array.from({ length: n }, () => new Array(n).fill(null));
  const finder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++)
      for (let c = -1; c <= 7; c++)
        if (m[r0 + r]?.[c0 + c] !== undefined) {
          const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
          m[r0 + r][c0 + c] = ring !== 2 && ring < 4;
        }
  };
  finder(0, 0);
  finder(0, n - 7);
  finder(n - 7, 0);
  if (v > 1) for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) m[n - 7 + r][n - 7 + c] = Math.max(Math.abs(r), Math.abs(c)) !== 1;
  for (let i = 8; i < n - 8; i++) m[6][i] = m[i][6] = i % 2 === 0;
  // Format: level M (00) and the mask, protected by a BCH code.
  let f = mask << 10;
  for (let i = 14; i >= 10; i--) if ((f >> i) & 1) f ^= 0x537 << (i - 10);
  f = ((mask << 10) | f) ^ 0x5412;
  const bit = (i: number) => ((f >> i) & 1) === 1;
  for (let i = 0; i < 15; i++) {
    const a = i < 6 ? [i, 8] : i < 8 ? [i + 1, 8] : i === 8 ? [8, 7] : [8, 14 - i],
      b = i < 8 ? [8, n - 1 - i] : [n - 15 + i, 8];
    m[a[0]][a[1]] = bit(i);
    m[b[0]][b[1]] = bit(i);
  }
  m[n - 8][8] = true;
  let k = 0;
  for (let right = n - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let i = 0; i < n; i++)
      for (const c of [right, right - 1]) {
        const up = ((right + 1) & 2) === 0,
          r = up ? n - 1 - i : i;
        if (m[r][c] !== null) continue;
        const on = k < words.length * 8 && ((words[k >> 3] >> (7 - (k & 7))) & 1) === 1;
        k++;
        m[r][c] = on !== MASKS[mask](r, c);
      }
  }
  return m as boolean[][];
}
/** How hard a pattern is to read; the mask with the lowest value is used. */
function penalty(m: boolean[][]): number {
  const n = m.length;
  let p = 0,
    dark = 0;
  for (const line of [m, m[0].map((_, c) => m.map((r) => r[c]))])
    for (const row of line) {
      let run = 1;
      for (let i = 1; i <= n; i++)
        if (i < n && row[i] === row[i - 1]) run++;
        else {
          if (run >= 5) p += run - 2;
          run = 1;
        }
      const s = row.map((x) => (x ? "1" : "0")).join("");
      for (const pat of ["10111010000", "00001011101"]) for (let at = s.indexOf(pat); at >= 0; at = s.indexOf(pat, at + 1)) p += 40;
    }
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++) {
      if (m[r][c]) dark++;
      if (r && c && m[r][c] === m[r - 1][c] && m[r][c] === m[r][c - 1] && m[r][c] === m[r - 1][c - 1]) p += 3;
    }
  return p + Math.floor(Math.abs((dark / (n * n)) * 20 - 10)) * 10;
}
/** The dark fields as an SVG path on a grid of `size` units, quiet zone included. */
export function qr(text: string): { size: number; path: string } {
  const bytes = [...new TextEncoder().encode(text)],
    v = [1, 2, 3, 4, 5, 6].find((x) => TOTAL[x] - EC[x] * BLOCKS[x] >= bytes.length + 2);
  if (!v) throw new Error("Too long for a QR code");
  const words = codewords(bytes, v),
    best = MASKS.map((_, i) => draw(v, words, i)).reduce((a, b) => (penalty(b) < penalty(a) ? b : a));
  let path = "";
  best.forEach((row, r) => row.forEach((on, c) => on && (path += `M${c + 4} ${r + 4}h1v1h-1z`)));
  return { size: best.length + 8, path };
}
