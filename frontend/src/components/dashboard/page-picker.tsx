import { useMemo, useState } from "react";
import { ChevronRight, ListTree, Loader2, Plus, Search } from "lucide-react";
import { discoverPages, type DiscoveredPage } from "@/lib/api";

type Section = { key: string; title: string; pages: DiscoveredPage[] };

/** Never render more rows than this per section (a 7,000-page sitemap stays fast). */
const ROWS_PER_SECTION = 200;

function pathOf(url: string) {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}` || "/";
  } catch {
    return url;
  }
}

/** The site's table of contents: pages grouped by their first path segment, in site order. */
function toSections(pages: DiscoveredPage[]): Section[] {
  const sections = new Map<string, Section>();
  for (const page of pages) {
    const first = pathOf(page.url).split(/[/?]/).filter(Boolean)[0] ?? "";
    const key = page.source === "start" || !first ? "/" : first;
    const title = key === "/" ? "Home" : `/${key}`;
    const section = sections.get(key) ?? { key, title, pages: [] };
    section.pages.push(page);
    sections.set(key, section);
  }
  return [...sections.values()];
}

export type PickerState = {
  /** The site's URL after redirects (the clone starts there). */
  siteUrl: string;
  pages: DiscoveredPage[];
  total: number;
};

/**
 * "Choose pages": lists the site's pages as a table of contents, so the user clones exactly
 * the pages they tick, plus any URLs they paste.
 */
export function PagePicker({
  url,
  limit,
  selected,
  onSelected,
  state,
  onState,
  disabled,
}: {
  url: string;
  /** Most pages the plan clones at once. */
  limit: number;
  selected: string[];
  onSelected: (pages: string[]) => void;
  state: PickerState | null;
  onState: (state: PickerState | null) => void;
  disabled?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Record<string, boolean>>({ "/": true });
  const [manual, setManual] = useState("");
  const chosen = useMemo(() => new Set(selected), [selected]);
  const full = selected.length >= limit;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const pages = state?.pages ?? [];
    return q ? pages.filter((p) => p.url.toLowerCase().includes(q)) : pages;
  }, [state, query]);
  const sections = useMemo(() => toSections(filtered), [filtered]);

  async function find() {
    const source = url.trim();
    if (!source) {
      setError("Enter the website URL first.");
      return;
    }
    setLoading(true);
    setError("");
    try {
      const result = await discoverPages(
        /^https?:\/\//i.test(source) ? source : `https://${source}`,
      );
      onState({ siteUrl: result.url, pages: result.pages, total: result.total });
      // Start with the home page and the pages the site links to from it (its menu).
      onSelected(
        result.pages
          .filter((p) => p.source !== "sitemap")
          .slice(0, Math.min(limit, 8))
          .map((p) => p.url),
      );
      setOpen({ "/": true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not list the pages of this site.");
    } finally {
      setLoading(false);
    }
  }

  function toggle(pageUrls: string[], on: boolean) {
    if (!on) {
      const drop = new Set(pageUrls);
      onSelected(selected.filter((u) => !drop.has(u)));
      return;
    }
    const next = [...selected];
    for (const u of pageUrls) {
      if (next.length >= limit) break;
      if (!chosen.has(u)) next.push(u);
    }
    onSelected(next);
  }

  function addManual() {
    if (!state) return;
    const origin = new URL(state.siteUrl).origin;
    const added: DiscoveredPage[] = [];
    const bad: string[] = [];
    for (const line of manual.split(/[\s,]+/).filter(Boolean)) {
      try {
        const raw = /^https?:\/\//i.test(line)
          ? line
          : line.startsWith("/")
            ? line
            : /^[^/]+\.[a-z]{2,}(\/|$)/i.test(line)
              ? `https://${line}`
              : `/${line}`;
        const u = new URL(raw, origin);
        if (u.origin !== origin) throw new Error("other site");
        u.hash = "";
        added.push({ url: u.href, source: "link" });
      } catch {
        bad.push(line);
      }
    }
    const known = new Set(state.pages.map((p) => p.url));
    const fresh = added.filter((p) => !known.has(p.url));
    onState({ ...state, pages: [...fresh, ...state.pages], total: state.total + fresh.length });
    toggle(
      added.map((p) => p.url),
      true,
    );
    setManual(bad.join("\n"));
    setError(bad.length ? `Not on ${new URL(origin).host}: ${bad.join(", ")}` : "");
  }

  if (!state) {
    return (
      <div className="mt-5 rounded-2xl border border-border p-4">
        <p className="text-sm">Pick exactly which pages to clone.</p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          We read the site's menu and sitemap and list its pages. Tick the ones you want, or paste
          specific URLs.
        </p>
        <button
          type="button"
          className="dashboard-button mt-4"
          onClick={() => void find()}
          disabled={disabled || loading}
        >
          {loading ? <Loader2 size={16} className="animate-spin" /> : <ListTree size={16} />}
          {loading ? "Reading the site…" : "Find pages"}
        </button>
        {error && (
          <p role="alert" className="mt-3 text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  }

  const host = (() => {
    try {
      return new URL(state.siteUrl).host;
    } catch {
      return state.siteUrl;
    }
  })();

  return (
    <div className="mt-5 rounded-2xl border border-border">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border p-4">
        <div className="min-w-0">
          <p className="text-sm">Contents of {host}</p>
          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
            {state.pages.length.toLocaleString()} pages listed
            {state.total > state.pages.length && ` (of ${state.total.toLocaleString()} found)`}
          </p>
        </div>
        <p className="text-sm tabular-nums" aria-live="polite">
          <span className={full ? "text-foreground" : ""}>{selected.length}</span>
          <span className="text-muted-foreground"> / {limit} selected</span>
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
        <div className="dashboard-search min-w-[200px] flex-1">
          <Search size={14} className="shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter pages, e.g. /blog"
            aria-label="Filter pages"
          />
        </div>
        <button
          type="button"
          className="dashboard-button text-xs"
          onClick={() =>
            toggle(
              filtered.map((p) => p.url),
              true,
            )
          }
          disabled={disabled || full}
        >
          Select {query ? "matching" : "all"} (up to {limit})
        </button>
        <button
          type="button"
          className="dashboard-button text-xs"
          onClick={() => onSelected([])}
          disabled={disabled || selected.length === 0}
        >
          Clear
        </button>
        <button
          type="button"
          className="dashboard-button text-xs"
          onClick={() => {
            onState(null);
            onSelected([]);
          }}
          disabled={disabled}
        >
          Re-scan
        </button>
      </div>
      <div className="max-h-[420px] overflow-auto p-2" role="group" aria-label="Pages to clone">
        {sections.length === 0 && (
          <p className="p-3 text-xs text-muted-foreground">No pages match “{query}”.</p>
        )}
        {sections.map((section) => {
          const urls = section.pages.map((p) => p.url);
          const count = urls.filter((u) => chosen.has(u)).length;
          const expanded = !!query || !!open[section.key];
          const single = section.pages.length === 1;
          return (
            <div key={section.key} className="rounded-xl">
              <div className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-accent/40">
                <button
                  type="button"
                  className={`grid h-6 w-6 place-items-center text-muted-foreground transition-transform ${expanded ? "rotate-90" : ""} ${single ? "invisible" : ""}`}
                  onClick={() => setOpen((o) => ({ ...o, [section.key]: !expanded }))}
                  aria-label={`${expanded ? "Collapse" : "Expand"} ${section.title}`}
                  aria-expanded={expanded}
                >
                  <ChevronRight size={14} />
                </button>
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 shrink-0 accent-white"
                    checked={count === urls.length}
                    ref={(el) => {
                      if (el) el.indeterminate = count > 0 && count < urls.length;
                    }}
                    onChange={(e) => toggle(urls, e.target.checked)}
                    disabled={disabled || (count === 0 && full)}
                  />
                  <span className="truncate">{single ? pathOf(urls[0] ?? "") : section.title}</span>
                </label>
                {!single && (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {count > 0 ? `${count}/` : ""}
                    {section.pages.length}
                  </span>
                )}
              </div>
              {expanded && !single && (
                <ul className="mb-1 ml-8 border-l border-border pl-3">
                  {section.pages.slice(0, ROWS_PER_SECTION).map((page) => {
                    const on = chosen.has(page.url);
                    return (
                      <li key={page.url}>
                        <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1 text-xs hover:bg-accent/40">
                          <input
                            type="checkbox"
                            className="h-3.5 w-3.5 shrink-0 accent-white"
                            checked={on}
                            onChange={(e) => toggle([page.url], e.target.checked)}
                            disabled={disabled || (!on && full)}
                          />
                          <span className={`truncate ${on ? "" : "text-muted-foreground"}`}>
                            {pathOf(page.url)}
                          </span>
                          {page.source === "sitemap" && (
                            <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wider text-muted-foreground/70">
                              sitemap
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                  {section.pages.length > ROWS_PER_SECTION && (
                    <li className="px-2 py-1 text-xs text-muted-foreground">
                      +{section.pages.length - ROWS_PER_SECTION} more — filter to find them
                    </li>
                  )}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      <div className="border-t border-border p-3">
        <label htmlFor="picker-manual" className="text-xs text-muted-foreground">
          Add specific pages (one URL or path per line)
        </label>
        <div className="mt-2 flex flex-col gap-2 sm:flex-row">
          <textarea
            id="picker-manual"
            rows={2}
            value={manual}
            onChange={(e) => setManual(e.target.value)}
            placeholder={`https://${host}/about\n/pricing`}
            className="min-h-[44px] flex-1 rounded-xl border border-border bg-transparent p-2 text-xs"
          />
          <button
            type="button"
            className="dashboard-button text-xs sm:self-start"
            onClick={addManual}
            disabled={disabled || !manual.trim() || full}
          >
            <Plus size={14} />
            Add
          </button>
        </div>
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        )}
        {full && (
          <p className="mt-2 text-xs text-muted-foreground">
            Your plan clones up to {limit} pages at a time.
          </p>
        )}
      </div>
    </div>
  );
}
