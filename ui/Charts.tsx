import { useEffect, useRef, useState } from "preact/hooks";
import { when } from "./format.ts";
import { acc } from "./store.ts";
const useW = (): [any, number] => {
  const r = useRef<HTMLDivElement>(null),
    [w, set] = useState(0);
  useEffect(() => {
    const o = new ResizeObserver((e) => set(Math.floor(e[0].contentRect.width)));
    o.observe(r.current!);
    return () => o.disconnect();
  }, []);
  return [r, w];
};
/** Share left in the windows of one account. One axis, 0–100 %. */
export function Lines({
  series,
  color,
  label,
}: {
  series: { name: string; main: boolean; pts: [number, number][] }[];
  color: string;
  label: string;
}) {
  const [ref, w] = useW(),
    [hx, setHx] = useState<number | null>(null),
    H = 116,
    L = 30,
    B = 18,
    T = 8,
    R = 8,
    t1 = Date.now(),
    t0 = Math.max(t1 - 7 * 86400e3, Math.min(...series.map((s) => s.pts[0][0]))),
    X = (t: number) => L + ((t - t0) / (t1 - t0)) * (w - L - R),
    Y = (v: number) => T + (1 - v / 100) * (H - T - B);
  const path = (p: [number, number][]) =>
    p
      .map((q, i) => {
        const prev = p[i - 1],
          gap = prev && q[1] > prev[1] + 1;
        return `${i ? (gap ? `L${X(q[0]).toFixed(1)},${Y(prev[1]).toFixed(1)}L` : "L") : "M"}${X(q[0]).toFixed(1)},${Y(q[1]).toFixed(1)}`;
      })
      .join("") + `L${X(t1).toFixed(1)},${Y(p.at(-1)![1]).toFixed(1)}`;
  const at = hx == null ? null : t0 + ((hx - L) / (w - L - R)) * (t1 - t0),
    val = (p: [number, number][]) => {
      let v: number | null = null;
      for (const q of p) {
        if (q[0] > at!) break;
        v = q[1];
      }
      return v;
    },
    span = t1 - t0,
    step = span > 3 * 86400e3 ? 86400e3 : span > 86400e3 ? 12 * 3600e3 : span > 8 * 3600e3 ? 4 * 3600e3 : 3600e3,
    ticks: number[] = [];
  const d0 = new Date(t0);
  d0.setMinutes(0, 0, 0);
  if (step >= 86400e3) d0.setHours(24);
  for (let t = d0.getTime(); t < t1; t += step) if (t > t0 && X(t) < w - 26) ticks.push(t);
  return (
    <div class="chart" ref={ref}>
      {w > 60 && (
        <>
          <svg
            width={w}
            height={H}
            role="img"
            aria-label={label}
            onPointerMove={(e) => {
              const b = (e.currentTarget as any).getBoundingClientRect();
              setHx(Math.max(L, Math.min(w - R, e.clientX - b.left)));
            }}
            onPointerLeave={() => setHx(null)}
          >
            {[0, 50, 100].map((v) => (
              <g>
                <line x1={L} x2={w - R} y1={Y(v)} y2={Y(v)} class="grid" />
                <text x={L - 6} y={Y(v) + 3.5} text-anchor="end">
                  {v}%
                </text>
              </g>
            ))}
            {ticks.map((t) => (
              <text x={X(t)} y={H - 4} text-anchor="middle">
                {step >= 86400e3
                  ? new Date(t).toLocaleDateString("en-GB", { weekday: "short" })
                  : new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
              </text>
            ))}
            {[...series]
              .sort((a, b) => Number(a.main) - Number(b.main))
              .map((s) => (
                <path d={path(s.pts)} class={`ln-p ${s.main ? `s-${color}` : "s-mute"}`} />
              ))}
            {hx != null && (
              <>
                <line x1={hx} x2={hx} y1={T} y2={H - B} class="cross" />
                {series.map((s) => {
                  const v = val(s.pts);
                  return v == null ? null : <circle cx={hx} cy={Y(v)} r="4" class={`pt ${s.main ? `f-${color}` : "f-mute"}`} />;
                })}
              </>
            )}
          </svg>
          <div class="leg">
            {series.map((s) => (
              <span>
                <i class={s.main ? `b-${color}` : "b-mute"} />
                {s.name}
              </span>
            ))}
          </div>
          {hx != null && at != null && (
            <div class="tip" style={{ left: Math.min(w - 150, Math.max(0, hx + 10)) }}>
              <b>{when(at)}</b>
              {series.map((s) => {
                const v = val(s.pts);
                return (
                  <div>
                    <i class={s.main ? `b-${color}` : "b-mute"} />
                    {s.name}
                    <em>{v == null ? "–" : `${Math.round(v)}%`}</em>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
/** Stacked columns per day, one colour per account. */
export function Bars({
  data,
  keys,
  fmt,
}: {
  data: { day: string; v: Record<string, number> }[];
  keys: string[];
  fmt: (n: number) => string;
}) {
  const [ref, w] = useW(),
    [h, setH] = useState<number | null>(null),
    H = 210,
    L = 46,
    B = 22,
    T = 10,
    tot = data.map((d) => keys.reduce((s, k) => s + (d.v[k] || 0), 0)),
    raw = Math.max(...tot, 1e-6),
    p = 10 ** Math.floor(Math.log10(raw)),
    max = [1, 2, 2.5, 5, 10].map((x) => x * p).find((x) => x >= raw)!,
    band = (w - L) / data.length,
    bw = Math.min(24, Math.max(1.5, band * 0.68)),
    Y = (v: number) => T + (1 - v / max) * (H - T - B),
    gap = bw > 5 ? 2 : 0,
    lab = Math.ceil(data.length / Math.max(1, Math.floor((w - L) / 62)));
  const day = (s: string) => new Date(s + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return (
    <div class="chart bars" ref={ref}>
      <div class="leg">
        {keys.map((k) => (
          <span>
            <i class={`b-${acc(k)?.color}`} />
            {acc(k)?.label}
          </span>
        ))}
      </div>
      {w > 60 && (
        <>
          <svg
            width={w}
            height={H}
            role="img"
            aria-label="Usage per day by account"
            onPointerLeave={() => setH(null)}
            onPointerMove={(e) => {
              const x = e.clientX - (e.currentTarget as any).getBoundingClientRect().left - L;
              setH(x < 0 ? null : Math.min(data.length - 1, Math.floor(x / band)));
            }}
          >
            {[0, 0.5, 1].map((f) => (
              <g>
                <line x1={L} x2={w} y1={Y(max * f)} y2={Y(max * f)} class="grid" />
                <text x={L - 8} y={Y(max * f) + 3.5} text-anchor="end">
                  {f ? fmt(max * f) : "0"}
                </text>
              </g>
            ))}
            {h != null && <rect x={L + h * band} y={T} width={band} height={H - T - B} class="hov" />}
            {data.map((d, i) => {
              let y = Y(0);
              const x = L + i * band + (band - bw) / 2,
                ks = keys.filter((k) => (d.v[k] || 0) > 0);
              return (
                <g>
                  {ks.map((k, n) => {
                    const hh = Y(0) - Y(d.v[k]),
                      top = n === ks.length - 1,
                      r = top ? Math.min(4, bw / 2, hh) : 0,
                      yy = y - hh,
                      y0 = y - (n ? gap : 0);
                    y = yy;
                    if (y0 - yy < 0.4) return null;
                    return (
                      <path
                        class={`f-${acc(k)?.color}`}
                        d={`M${x},${y0}V${yy + r}Q${x},${yy} ${x + r},${yy}H${x + bw - r}Q${x + bw},${yy} ${x + bw},${yy + r}V${y0}Z`}
                      />
                    );
                  })}
                  {i % lab === 0 && (
                    <text x={L + i * band + band / 2} y={H - 6} text-anchor="middle">
                      {day(d.day)}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          {h != null && data[h] && (
            <div class="tip" style={{ left: Math.min(w - 190, Math.max(0, L + h * band + band + 6)) }}>
              <b>{day(data[h].day)}</b>
              {keys
                .filter((k) => data[h].v[k])
                .map((k) => (
                  <div>
                    <i class={`b-${acc(k)?.color}`} />
                    {acc(k)?.label}
                    <em>{fmt(data[h].v[k])}</em>
                  </div>
                ))}
              <div class="tt-t">
                Total<em>{fmt(tot[h])}</em>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
