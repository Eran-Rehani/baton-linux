const P: Record<string, any> = {
  now: (
    <>
      <circle cx="8" cy="8" r="5.75" />
      <path d="M8 4.8V8l2.2 1.6" />
    </>
  ),
  relay: (
    <>
      <path d="M2.5 5.5h8.2M8.4 3l2.6 2.5L8.4 8M13.5 10.5H5.3M7.6 8 5 10.5 7.6 13" />
    </>
  ),
  capacity: (
    <>
      <path d="M2.6 11.6a5.9 5.9 0 1 1 10.8 0" />
      <path d="m8 9.2 2.6-3" />
      <circle cx="8" cy="9.4" r=".9" />
    </>
  ),
  insights: (
    <>
      <path d="M2.5 13.5h11M4.5 11V7.5M8 11V3.5M11.5 11V6" />
    </>
  ),
  systems: (
    <>
      <rect x="2.5" y="3" width="11" height="4" rx="1.2" />
      <rect x="2.5" y="9" width="11" height="4" rx="1.2" />
      <path d="M5 5h.01M5 11h.01" />
    </>
  ),
  connections: (
    <>
      <path d="M6.6 9.4 9.4 6.6M7.2 4.9l1.4-1.4a2.75 2.75 0 0 1 3.9 3.9l-1.4 1.4M8.8 11.1l-1.4 1.4a2.75 2.75 0 0 1-3.9-3.9l1.4-1.4" />
    </>
  ),
  settings: (
    <>
      <circle cx="8" cy="8" r="2" />
      <path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.8 3.8l1.1 1.1M11.1 11.1l1.1 1.1M12.2 3.8l-1.1 1.1M4.9 11.1l-1.1 1.1" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.2" />
      <path d="m10.2 10.2 3.3 3.3" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  shell: <path d="m3 4.5 3.5 3.5L3 11.5M8 11.5h5" />,
  edit: <path d="M3 13l.7-2.9 6.9-6.9a1.3 1.3 0 0 1 1.8 0l.4.4a1.3 1.3 0 0 1 0 1.8L5.9 12.3 3 13Z" />,
  write: (
    <>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M8 7v4M6 9h4" />
    </>
  ),
  read: (
    <>
      <path d="M4 2.5h5l3 3v8H4z" />
      <path d="M6 7.5h4M6 10h4" />
    </>
  ),
  web: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5c2 1.8 2 9.2 0 11M8 2.5c-2 1.8-2 9.2 0 11" />
    </>
  ),
  agent: (
    <>
      <circle cx="5" cy="4.5" r="1.8" />
      <circle cx="11.5" cy="8" r="1.6" />
      <circle cx="5" cy="11.8" r="1.6" />
      <path d="M5 6.3v3.9M6.6 5.3l3.4 1.9" />
    </>
  ),
  todo: (
    <>
      <path d="m2.8 4.4 1.1 1.1 1.8-2M2.8 10.6l1.1 1.1 1.8-2M8 4.5h5.2M8 11h5.2" />
    </>
  ),
  plan: (
    <>
      <path d="M3 3.5h10M3 7h7M3 10.5h8.5M3 14h4" />
    </>
  ),
  ask: (
    <>
      <circle cx="8" cy="8" r="5.7" />
      <path d="M6.3 6.4a1.75 1.75 0 1 1 2.5 1.6c-.6.3-.8.6-.8 1.2M8 11.2h.01" />
    </>
  ),
  mcp: (
    <>
      <path d="M6 2.5v3M10 2.5v3M4 5.5h8V8a4 4 0 0 1-8 0zM8 12v2" />
    </>
  ),
  other: (
    <>
      <circle cx="8" cy="8" r="2.4" />
    </>
  ),
  think: (
    <>
      <path d="M5.6 11.2A4 4 0 1 1 10.4 11.2V12.6H5.6zM6.6 14.3h2.8" />
    </>
  ),
  send: <path d="M8 13V3.4M4 7.2 8 3.2l4 4" />,
  stop: <rect x="4.5" y="4.5" width="7" height="7" rx="1.4" fill="currentColor" stroke="none" />,
  check: <path d="m3.2 8.4 3 3 6.6-7" />,
  x: <path d="m4 4 8 8M12 4l-8 8" />,
  chev: <path d="m6 4 4 4-4 4" />,
  down: <path d="m4 6 4 4 4-4" />,
  up: <path d="m4 10 4-4 4 4" />,
  more: (
    <>
      <circle cx="3.5" cy="8" r=".9" fill="currentColor" />
      <circle cx="8" cy="8" r=".9" fill="currentColor" />
      <circle cx="12.5" cy="8" r=".9" fill="currentColor" />
    </>
  ),
  pin: <path d="M9.6 2.6 13.4 6.4 10.6 7.6 8.2 12 4 7.8 8.4 5.4zM6 10l-3.4 3.4" />,
  side: (
    <>
      <rect x="2.3" y="3" width="11.4" height="10" rx="1.8" />
      <path d="M10 3v10" />
    </>
  ),
  handoff: (
    <>
      <path d="M2.5 8h9M8.3 4.8 11.5 8l-3.2 3.2" />
      <path d="M13.8 3.5v9" />
    </>
  ),
  shield: (
    <>
      <path d="M8 2.3 13 4v4c0 3-2.2 4.9-5 5.8C5.2 12.9 3 11 3 8V4z" />
      <path d="m5.9 8 1.5 1.5 2.8-3" />
    </>
  ),
  branch: (
    <>
      <circle cx="4.5" cy="3.8" r="1.5" />
      <circle cx="4.5" cy="12.2" r="1.5" />
      <circle cx="11.5" cy="5.6" r="1.5" />
      <path d="M4.5 5.3v5.4M11.5 7.1c0 2.4-3.5 2-6 3.8" />
    </>
  ),
  term: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.8" />
      <path d="m4.8 6.3 1.9 1.8-1.9 1.8M8.3 10h2.6" />
    </>
  ),
  folder: <path d="M2.3 4.4c0-.7.5-1.2 1.2-1.2h2.7l1.4 1.6h4.9c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2 1.2h-9c-.7 0-1.2-.5-1.2-1.2z" />,
  clock: (
    <>
      <circle cx="8" cy="8" r="5.7" />
      <path d="M8 4.7V8l2.3 1.4" />
    </>
  ),
  compare: (
    <>
      <rect x="2.3" y="3" width="4.6" height="10" rx="1.2" />
      <rect x="9.1" y="3" width="4.6" height="10" rx="1.2" />
    </>
  ),
  warn: (
    <>
      <path d="M8 2.8 14 13H2z" />
      <path d="M8 6.6v3M8 11.3h.01" />
    </>
  ),
  info: (
    <>
      <circle cx="8" cy="8" r="5.7" />
      <path d="M8 7.4v3.4M8 5.2h.01" />
    </>
  ),
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5v-2c0-.6-.4-1-1-1h-6c-.6 0-1 .4-1 1v6c0 .6.4 1 1 1h2" />
    </>
  ),
  archive: (
    <>
      <rect x="2.3" y="3" width="11.4" height="3" rx=".8" />
      <path d="M3.3 6v6c0 .6.4 1 1 1h7.4c.6 0 1-.4 1-1V6M6.5 8.6h3" />
    </>
  ),
  ext: <path d="M6.5 3.5h-3v9h9v-3M9 3h4v4M13 3 7.5 8.5" />,
  clip: <path d="m12.6 7.4-4.8 4.8a2.9 2.9 0 0 1-4.1-4.1l5.2-5.2a1.9 1.9 0 0 1 2.7 2.7L6.5 10.7a1 1 0 0 1-1.4-1.4l4.4-4.4" />,
  refresh: <path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.6v2.6h-2.6" />,
  back: <path d="M9.8 3.5 5.3 8l4.5 4.5" />,
  fwd: <path d="M6.2 3.5 10.7 8l-4.5 4.5" />,
  spark: <path d="M8 2.2c.5 3.4 2.4 5.3 5.8 5.8-3.4.5-5.3 2.4-5.8 5.8-.5-3.4-2.4-5.3-5.8-5.8C5.6 7.5 7.5 5.6 8 2.2Z" />,
  eye: (
    <>
      <path d="M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8Z" />
      <circle cx="8" cy="8" r="1.9" />
    </>
  ),
  laptop: <path d="M3.4 3.6h9.2v6.6H3.4zM1.6 12.6h12.8" />,
  desktop: <path d="M2.4 3h11.2v7.4H2.4zM6 13.4h4M8 10.4v3" />,
  handheld: (
    <>
      <rect x="1.4" y="4.4" width="13.2" height="7.2" rx="2.4" />
      <path d="M5 6.4h6v3.2H5zM3.2 7h.01M12.8 9h.01" />
    </>
  ),
  cluster: <path d="M2.6 2.8h4.2v4.2H2.6zM9.2 2.8h4.2v4.2H9.2zM2.6 9.2h4.2v4.2H2.6zM9.2 9.2h4.2v4.2H9.2z" />,
  home: <path d="M2.8 7.4 8 3l5.2 4.4M4.2 6.6v6.2h7.6V6.6" />,
  download: <path d="M8 2.8v7.4M5 7.4l3 3 3-3M3 13.2h10" />,
  screen: <path d="M2.4 3.4h11.2v7.8H2.4zM6.8 5.7v3.2l2.8-1.6zM5.6 13.4h4.8" />,
  lock: (
    <>
      <rect x="3.6" y="7" width="8.8" height="6.4" rx="1.4" />
      <path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" />
    </>
  ),
  sessions: <path d="M2.6 4h10.8M2.6 8h10.8M2.6 12h6.8" />,
  share: <path d="M8 9.6V2.4M5.4 4.8 8 2.2l2.6 2.6M5 7H3.6v6.4h8.8V7H11" />,
  phone: (
    <>
      <rect x="4.6" y="1.8" width="6.8" height="12.4" rx="1.7" />
      <path d="M7.2 12.2h1.6" />
    </>
  ),
  bell: <path d="M4 11V7.4a4 4 0 0 1 8 0V11l1.1 1.4H2.9zM6.7 14h2.6" />,
  filter: <path d="M2.5 4.5h11M4.8 8h6.4M6.8 11.5h2.4" />,
  moon: <path d="M13 9.6A5.4 5.4 0 0 1 6.4 3 5.4 5.4 0 1 0 13 9.6Z" />,
  bolt: <path d="M9 2 3.8 9H8l-1 5 5.2-7H8z" />,
  cpu: (
    <>
      <rect x="4" y="4" width="8" height="8" rx="1.4" />
      <path d="M6.3 1.8V4M9.7 1.8V4M6.3 12v2.2M9.7 12v2.2M1.8 6.3H4M1.8 9.7H4M12 6.3h2.2M12 9.7h2.2" />
    </>
  ),
};
export const Icon = ({ n, s = 16, c = "" }: { n: string; s?: number; c?: string }) => (
  <svg
    class={`ic ${c}`}
    width={s}
    height={s}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.35"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {P[n] || P.other}
  </svg>
);
/** The mark: a relay baton in motion. */
export const Mark = ({ s = 20 }: { s?: number }) => (
  <svg class="mark" width={s} height={s} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3 15.8C5.4 8.6 10.6 4.6 17.4 4.4" fill="none" stroke-width="2.6" stroke-linecap="round" />
    <path d="M7.6 19 19 7.6" stroke="currentColor" stroke-width="4.8" stroke-linecap="round" />
  </svg>
);
