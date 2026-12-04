/** Pages the cloner reported in its job log, in discovery order, linked into a URL tree. */
export type CrawlNode = {
  url: string;
  /** Host-less label ("/about", or the host for the start page). */
  label: string;
  /** Index of the parent node (closest earlier URL whose path is a prefix), -1 for the root. */
  parent: number;
  depth: number;
  state: "visiting" | "captured" | "skipped";
};

/** "  [3/8] https://site.ge/about" — the cloner starts capturing that page. */
const VISIT = /\[\d+\/\d+\]\s+(https?:\/\/\S+)/;
/** "  [SKIP] https://site.ge/x: reason" (and the fallback/retry failure variants). */
const SKIP = /\[(?:SKIP|FALLBACK SKIP|FALLBACK FAIL|RETRY FAIL)\]\s+(https?:\/\/\S+?):\s/;

function normalize(raw: string) {
  try {
    const url = new URL(raw);
    url.hash = "";
    const path = url.pathname.replace(/\/+$/, "") || "/";
    return { key: `${url.host}${path}${url.search}`, host: url.host, path, search: url.search };
  } catch {
    return null;
  }
}

function segments(path: string) {
  return path.split("/").filter(Boolean);
}

/** Rebuilds the crawl from the full log (idempotent, so a re-fetched log gives the same tree). */
export function parseCrawl(lines: readonly string[]): CrawlNode[] {
  const nodes: CrawlNode[] = [];
  const paths: string[][] = [];
  const index = new Map<string, number>();
  let visiting = -1;

  const add = (raw: string) => {
    const n = normalize(raw);
    if (!n) return -1;
    const known = index.get(n.key);
    if (known !== undefined) return known;
    const segs = segments(n.path);
    let parent = nodes.length ? 0 : -1;
    let best = 0;
    nodes.forEach((_, i) => {
      const p = paths[i] ?? [];
      if (i === 0 || p.length <= best || p.length >= segs.length) return;
      if (p.every((s, k) => segs[k] === s)) {
        parent = i;
        best = p.length;
      }
    });
    const depth = parent < 0 ? 0 : (nodes[parent]?.depth ?? 0) + 1;
    nodes.push({
      url: raw,
      label: parent < 0 ? n.host : `${n.path}${n.search}`,
      parent,
      depth,
      state: "captured",
    });
    paths.push(segs);
    index.set(n.key, nodes.length - 1);
    return nodes.length - 1;
  };

  for (const line of lines) {
    const visit = VISIT.exec(line);
    if (visit?.[1]) {
      const i = add(visit[1]);
      if (i < 0) continue;
      const previous = nodes[visiting];
      if (previous && previous.state === "visiting") previous.state = "captured";
      const node = nodes[i];
      if (node) node.state = "visiting";
      visiting = i;
      continue;
    }
    const skip = SKIP.exec(line);
    if (skip?.[1]) {
      const n = normalize(skip[1]);
      const i = n ? index.get(n.key) : undefined;
      const node = i === undefined ? undefined : nodes[i];
      if (node) node.state = "skipped";
    }
  }
  return nodes;
}
