import type { CrawlNode } from "@/lib/crawl-log";

const W = 640;
const H = 260;
const CX = W / 2;
const CY = H / 2;
const MAX_NODES = 60;
const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** Stable position per node: golden-angle spiral, pushed outwards by URL depth. */
function place(i: number, depth: number) {
  if (i === 0) return { x: CX, y: CY };
  const ring = Math.min(3, Math.max(1, depth));
  const radius = 26 + ring * 22 + (i % 4) * 5;
  const angle = i * GOLDEN;
  return { x: CX + Math.cos(angle) * radius * 2.6, y: CY + Math.sin(angle) * radius };
}

function short(label: string, max = 26) {
  return label.length > max ? `${label.slice(0, max - 1)}…` : label;
}

/**
 * The live map of the site being cloned: every page the cloner reports appears as a node,
 * linked to its parent URL, as it is discovered. Nothing here is simulated.
 */
export function SiteMap({ nodes, running }: { nodes: CrawlNode[]; running: boolean }) {
  const shown = nodes.slice(0, MAX_NODES);
  const points = shown.map((n, i) => place(i, n.depth));
  const stateOf = (n: CrawlNode) => (n.state === "visiting" && !running ? "captured" : n.state);
  const captured = nodes.filter((n) => stateOf(n) === "captured").length;
  const skipped = nodes.filter((n) => n.state === "skipped").length;
  const active = running ? nodes.findIndex((n) => n.state === "visiting") : -1;
  const activeNode = nodes[active];
  return (
    <div className="surface site-map rounded-3xl p-5 md:p-6" data-running={String(running)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[10px] uppercase tracking-widest text-muted-foreground">
            Live site map
          </p>
          <p className="mt-1 text-sm tabular-nums">
            {nodes.length} page{nodes.length === 1 ? "" : "s"} found · {captured} captured
            {skipped > 0 && <span className="text-muted-foreground"> · {skipped} skipped</span>}
          </p>
        </div>
        {activeNode && (
          <p
            className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"
            aria-live="polite"
          >
            <span className="engine-live shrink-0" aria-hidden="true" />
            <span className="shrink-0">Now visiting</span>
            <span key={activeNode.url} className="clone-status truncate text-foreground">
              {activeNode.label}
            </span>
          </p>
        )}
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="mt-4 h-auto w-full"
        role="img"
        aria-label={`Map of ${nodes.length} pages discovered on the site`}
      >
        <g fill="none" stroke="var(--muted-foreground)" strokeOpacity=".45">
          {shown.map((n, i) => {
            const from = points[n.parent];
            const to = points[i];
            if (!from || !to) return null;
            const mx = (from.x + to.x) / 2;
            const my = (from.y + to.y) / 2 - 18;
            return (
              <path
                key={n.url}
                className="map-edge"
                pathLength={1}
                d={`M${from.x} ${from.y}Q${mx} ${my} ${to.x} ${to.y}`}
              />
            );
          })}
        </g>
        {shown.map((n, i) => {
          const p = points[i];
          if (!p) return null;
          const state = stateOf(n);
          const root = i === 0;
          return (
            <g key={n.url} className="map-node" data-state={state}>
              <title>{`${n.label} — ${state}`}</title>
              {state === "visiting" && (
                <circle
                  className="map-ping"
                  cx={p.x}
                  cy={p.y}
                  r={root ? 9 : 6}
                  fill="none"
                  stroke="var(--foreground)"
                />
              )}
              <circle
                cx={p.x}
                cy={p.y}
                r={root ? 7 : 4}
                fill={state === "skipped" ? "var(--background)" : "var(--foreground)"}
                fillOpacity={state === "captured" && !root ? 0.7 : 1}
                stroke={state === "skipped" ? "var(--muted-foreground)" : "var(--card)"}
                strokeWidth={state === "skipped" ? 1 : 2}
                strokeDasharray={state === "skipped" ? "2 2" : undefined}
              />
              {(root || state === "visiting") && (
                <text
                  x={p.x}
                  y={p.y + (root ? 22 : 18)}
                  textAnchor="middle"
                  fontSize={root ? 12 : 11}
                  fill="var(--foreground)"
                  className="map-label"
                >
                  {short(n.label)}
                </text>
              )}
            </g>
          );
        })}
        {nodes.length > MAX_NODES && (
          <text x={W - 8} y={H - 8} textAnchor="end" fontSize="11" fill="var(--muted-foreground)">
            +{nodes.length - MAX_NODES} more
          </text>
        )}
      </svg>
    </div>
  );
}
