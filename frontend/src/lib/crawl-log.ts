/** Pages the cloner reported in its job log, in discovery order, linked into a URL tree. */
export type CrawlNode = {
  url: string;
  /** Host-less label ("/about", or the host for the start page). */
  label: string;
  /** Index of the parent node (closest earlier URL whose path is a prefix), -1 for the root. */
  parent: number;
  depth: number;
  state: "visiting" | "captured" | "skipped";
  /** Order in which the cloner last started this page (higher = more recent). */
  seq: number;
};

/**
 * "  [3/8] https://site.ge/about" — the cloner starts capturing that page;
 * "  [3/8] ✓ https://site.ge/about  (assets: …)" — it finished. Pages run in parallel.
 */
const VISIT = /\[\d+\/\d+\]\s+(✓\s+)?(https?:\/\/\S+)/;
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

/** The page the cloner started most recently that is still in progress. */
export function currentCrawlNode(nodes: readonly CrawlNode[]) {
  let current: CrawlNode | undefined;
  for (const n of nodes)
    if (n.state === "visiting" && (!current || n.seq > current.seq)) current = n;
  return current;
}

/** Rebuilds the crawl from the full log (idempotent, so a re-fetched log gives the same tree). */
export function parseCrawl(lines: readonly string[]): CrawlNode[] {
  const nodes: CrawlNode[] = [];
  const paths: string[][] = [];
  const index = new Map<string, number>();
  let seq = 0;
  let sawDone = false;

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
      state: "visiting",
      seq: 0,
    });
    paths.push(segs);
    index.set(n.key, nodes.length - 1);
    return nodes.length - 1;
  };

  for (const line of lines) {
    const visit = VISIT.exec(line);
    if (visit?.[2]) {
      const node = nodes[add(visit[2])];
      if (!node) continue;
      if (visit[1]) {
        node.state = "captured"; // ✓ — done (also after an earlier skip + retry)
        sawDone = true;
      } else if (node.state !== "captured") {
        node.state = "visiting";
        node.seq = ++seq;
      }
      continue;
    }
    const skip = SKIP.exec(line);
    if (skip?.[1]) {
      const n = normalize(skip[1]);
      const i = n ? index.get(n.key) : undefined;
      const node = i === undefined ? undefined : nodes[i];
      if (node && node.state !== "captured") node.state = "skipped";
    }
  }
  // Static/fallback crawls log no ✓ lines and go one page at a time: only the latest is live.
  if (!sawDone) {
    const current = currentCrawlNode(nodes);
    for (const n of nodes) if (n.state === "visiting" && n !== current) n.state = "captured";
  }
  return nodes;
}
