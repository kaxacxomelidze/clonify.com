import { useCallback, useEffect, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Download,
  Figma,
  Github,
  Globe,
  Loader2,
  Pencil,
  Play,
  RotateCcw,
  Square,
} from "lucide-react";
import { CapturePipeline } from "@/components/dashboard/pipeline";
import { CloneProgress, LiveNumber } from "@/components/dashboard/clone-progress";
import { SiteMap } from "@/components/dashboard/site-map";
import { PagePicker, type PickerState } from "@/components/dashboard/page-picker";
import { currentCrawlNode, parseCrawl, type CrawlNode } from "@/lib/crawl-log";
import { ExportFigmaDialog } from "@/components/dashboard/export-figma-dialog";
import { GitHubPushDialog } from "@/components/dashboard/github-push-dialog";
import { useDashboardWorkspace } from "@/components/dashboard/workspace";
import type { CloneJob } from "@/components/dashboard/data";
import {
  ApiError,
  downloadZipBlob,
  syncWhopCheckout,
  triggerBrowserDownload,
  type CloneJobResponse,
} from "@/lib/api";
import { ProtectedSiteCard } from "@/components/dashboard/protected-site";
import { HelperOnboarding } from "@/components/dashboard/helper-onboarding";
import { HardPaywall } from "@/components/dashboard/hard-paywall";
import { useInteractivePreview } from "@/hooks/use-interactive-preview";
import { useAuth } from "@/hooks/use-auth";

export const Route = createFileRoute("/dashboard/")({
  head: () => ({
    meta: [
      { title: "Clone a website — Clonyfy dashboard" },
      {
        name: "description",
        content: "Clone a website, edit pages, export ZIP / Figma, and push to GitHub.",
      },
    ],
  }),
  component: ClonePage,
});

const HELPER_RESUME_KEY = "clonyfy_helper_resume";

type Run = {
  id: string;
  domain: string;
  /** Requested page budget (the job's target), not what was captured. */
  pages: number;
  /** Pages the job has actually captured so far. */
  captured?: number;
  depth: number;
  respectRobots: boolean;
  fullSite?: boolean;
  outDir?: string;
  assets?: number;
  routes?: number;
  startedAt?: string;
  status?: string;
};

/** Wrapper lines that say *that* the clone failed, never *why* (checked after cleaning). */
const GENERIC_FAILURE = /^(Clone process exited with code.*|Fatal error|at\s.*|)$/i;
const FAILURE_LINE =
  /\[ERROR\]|^\s*Error:|robots\.txt blocks|captured 0 pages|timed out|Could not start|protected by/i;

/** The cloner's "robots.txt blocks cloning" failure — offer a one-click retry without it. */
const ROBOTS_BLOCK = /robots\.txt (blocks|disallows)/i;

/** Protected site on the free plan: the Helper extension needs a paid plan. */
function HelperPaidNotice({ site, vendor }: { site: string; vendor: string }) {
  return (
    <section className="surface rounded-3xl p-5 md:p-8" aria-label="Extension needed">
      <p className="eyebrow">Extension needed</p>
      <h2 className="mt-2 font-display text-2xl">{site} needs the Clonyfy Helper extension.</h2>
      <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground">
        {site} is protected by {vendor}, so our servers can&apos;t open it. Install the Clonyfy
        Helper extension and it clones the site from your own browser. The extension is available
        after you buy a plan.
      </p>
      <Link
        to="/dashboard/billing"
        className="dashboard-button mt-5 inline-flex bg-primary text-primary-foreground"
      >
        Choose a plan to use the extension
      </Link>
    </section>
  );
}

/** Strip every log prefix the server and cloner stack up ("[ERROR] [ERROR]   Error: …"). */
function cleanLogLine(line: string) {
  return line.replace(/^(?:\s*\[(?:ERROR|WARN|INFO)\]|\s*Error:)+\s*/i, "").trim();
}

/** The cloner's own explanation from the job log (newest first), not the exit-code line. */
function cloneFailureReason(logs: string[]) {
  if (logs.some((l) => /Clone (stopped|cancelled) by user/i.test(l)))
    return "Clone stopped before any page was captured.";
  const reversed = [...logs].reverse();
  const specific = reversed.find(
    (l) => FAILURE_LINE.test(l) && !GENERIC_FAILURE.test(cleanLogLine(l)),
  );
  if (specific) return cleanLogLine(specific);
  const generic = reversed.find((l) => /Clone process exited|error/i.test(l));
  return generic ? cleanLogLine(generic) : "Clone failed. Check the URL and try again.";
}

function ClonePage() {
  const { addJob, refreshJobs } = useDashboardWorkspace();
  const { user, usage, refresh } = useAuth();
  const [url, setUrl] = useState("");
  const [maxPages, setMaxPages] = useState(8);
  const [depth, setDepth] = useState(2);
  const [respectRobots, setRespectRobots] = useState(true);
  /** Auto: crawl up to N pages · Pick: exactly the ticked pages · Max: the whole site. */
  const [mode, setMode] = useState<"auto" | "pick" | "max">("auto");
  const maxMode = mode === "max";
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [phase, setPhase] = useState<"idle" | "running" | "protected" | "done" | "error">("idle");
  /** Protected site: the offer to capture it with the Clonyfy Helper (from the job status). */
  const [helperOffer, setHelperOffer] = useState<NonNullable<CloneJobResponse["helper"]> | null>(
    null,
  );
  const [progress, setProgress] = useState(0);
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [logTail, setLogTail] = useState<string[]>([]);
  /** Stop clone: ask once inline, then stop on the server (captured pages are kept). */
  const [stopState, setStopState] = useState<"" | "confirm" | "stopping">("");
  /** Pages the cloner has reported so far (parsed from the full job log). */
  const [crawl, setCrawl] = useState<CrawlNode[]>([]);
  const [githubOpen, setGithubOpen] = useState(false);
  const [figmaOpen, setFigmaOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState("");
  const [zipProgress, setZipProgress] = useState<{ pct: number; stage: string } | null>(null);
  const { src: previewSrc } = useInteractivePreview(run?.outDir, phase === "done");
  const busy = phase === "running";
  const fullSiteAllowed =
    user?.planLimits?.fullSiteAllowed === true || usage?.limits?.fullSiteAllowed === true;
  const useMax = fullSiteAllowed && maxMode;
  /** The Clonyfy Helper extension comes with any paid plan. */
  const helperAllowed = !!user && String(user.plan || "free").toLowerCase() !== "free";
  const planMaxPages = user?.planLimits?.maxPages ?? usage?.limits?.maxPages ?? 60;
  const pickLimit = fullSiteAllowed
    ? (user?.planLimits?.fullSiteMaxPages ?? usage?.limits?.fullSiteMaxPages ?? planMaxPages)
    : planMaxPages;

  // Hard paywall: a free user who has used their monthly clones (and has no add-on credits left)
  // must pick a plan to keep going. The X opens the exit-intent downsell instead of closing.
  const [paywallClosed, setPaywallClosed] = useState(false);
  const cloneLimit = user?.planLimits?.clonesPerMonth ?? usage?.limits?.clonesPerMonth ?? null;
  const credits = user?.cloneCredits ?? usage?.cloneCredits ?? 0;
  const mustUpgrade =
    !!user &&
    String(user.plan).toLowerCase() === "free" &&
    cloneLimit != null &&
    (usage?.clonesThisMonth ?? 0) >= cloneLimit &&
    credits <= 0;

  // Back from the add-on checkout: settle the credit now instead of waiting for the webhook.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("addon") !== "success") return;
    params.delete("addon");
    const rest = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${rest ? `?${rest}` : ""}`);
    let cancelled = false;
    void (async () => {
      setNotice("Payment received — adding your clones…");
      for (let attempt = 0; attempt < 6 && !cancelled; attempt++) {
        await syncWhopCheckout().catch(() => null);
        await refresh();
        await new Promise((r) => setTimeout(r, 2500));
      }
      if (!cancelled) setNotice("Your extra clones are ready.");
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  useEffect(() => {
    try {
      const pending = sessionStorage.getItem("clonyfy_pending_clone_url");
      if (pending) {
        setUrl(pending);
        sessionStorage.removeItem("clonyfy_pending_clone_url");
      }
    } catch {
      /* ignore */
    }
  }, []);

  // A clone waiting for the Clonyfy Helper survives a reload: installing the helper only
  // reaches tabs loaded after the install, so the card reloads the page once it's added.
  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(HELPER_RESUME_KEY);
      if (!saved) return;
      const resumed = JSON.parse(saved) as Run;
      if (!resumed?.id) return;
      setRun(resumed);
      setUrl(`https://${resumed.domain}/`);
      setProgress(5); // where the server's attempt left it (no pages yet)
      setPhase("running"); // the status poll moves it back to "protected" with a fresh offer
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    try {
      if (phase === "protected" && run)
        sessionStorage.setItem(HELPER_RESUME_KEY, JSON.stringify(run));
      else if (phase === "done" || phase === "error" || phase === "idle")
        sessionStorage.removeItem(HELPER_RESUME_KEY);
    } catch {
      /* ignore */
    }
  }, [phase, run]);

  useEffect(() => {
    if (!fullSiteAllowed && maxMode) setMode("auto");
  }, [fullSiteAllowed, maxMode]);

  useEffect(() => {
    if ((phase !== "running" && phase !== "protected") || !run?.id) return;
    const jobId = run.id;
    const fullSiteRun = !!run.fullSite;
    const targetPages = Math.max(1, fullSiteRun ? 50 : run.pages || maxPages);
    let cancelled = false;
    let logsFrom = 0;
    const allLogs: string[] = [];
    const poll = async () => {
      try {
        const { fetchJobStatus } = await import("@/lib/api");
        const job = await fetchJobStatus(jobId, logsFrom);
        if (cancelled) return;
        if (Array.isArray(job.logs) && job.logs.length) {
          allLogs.push(...job.logs);
          logsFrom += job.logs.length;
          setLogTail(allLogs.slice(-8));
          setCrawl(parseCrawl(allLogs));
        }
        const pages = Number(job.pages) || 0;
        const status = String(job.status || "");
        const pct =
          status === "done"
            ? 100
            : status === "saving"
              ? 95
              : fullSiteRun
                ? Math.min(90, Math.round(8 + Math.min(pages, 200) * 0.4))
                : Math.min(90, Math.round((pages / targetPages) * 85) + 5);
        // Only forwards: a helper clone hands over at 90% while its server build reports 0 pages.
        if (status !== "error")
          setProgress((current) => (status === "done" ? 100 : Math.max(current, pct)));
        setRun((current) => {
          if (!current || current.id !== jobId) return current;
          const next: Run = {
            ...current,
            captured: Math.max(pages, current.captured || 0),
            assets: Number(job.assets) || current.assets || 0,
            routes: Number(job.apiRoutes) || current.routes || 0,
            status,
            fullSite: current.fullSite || !!job.fullSite,
          };
          if (job.outDir) next.outDir = job.outDir;
          if (job.startedAt) next.startedAt = job.startedAt;
          return next;
        });
        if (status === "done") {
          const doneJob: CloneJob = {
            id: jobId,
            domain: job.hostname || run.domain,
            pages: pages || run.pages,
            assets: Number(job.assets) || 0,
            routes: Number(job.apiRoutes) || 0,
            elapsed: "—",
            startedAt: job.startedAt
              ? new Date(job.startedAt).toLocaleTimeString("en-US")
              : new Date().toLocaleTimeString("en-US"),
            status: "done",
          };
          if (job.outDir) doneJob.outDir = job.outDir;
          addJob(doneJob);
          void refreshJobs();
          setPhase("done");
          setProgress(100);
          // Pages the site's bot protection refused part-way through (rate limit, Cloudflare).
          const blocked = new Set(
            allLogs
              .map((l) => /\[SKIP\]\s+(\S+?):\s*Blocked by (.+?) bot protection/i.exec(l))
              .filter((m): m is RegExpExecArray => !!m)
              .map((m) => `${m[1]}|${m[2]}`),
          );
          if (blocked.size) {
            const vendor = [...blocked][0]?.split("|")[1] || "the site's";
            setNotice(
              `Capture complete, but ${blocked.size} page${blocked.size === 1 ? " was" : "s were"} blocked by ${vendor} bot protection and not cloned. ` +
                (helperAllowed
                  ? "Clone those pages again later, or with the Clonyfy Helper extension."
                  : "The Clonyfy Helper extension can clone them from your browser — it's available after you buy a plan."),
            );
          } else {
            setNotice("Capture complete. Use Edit, ZIP, Figma, or GitHub below.");
          }
          return;
        }
        // Bot-protected site: offer the Clonyfy Helper instead of a dead end.
        if (status === "needs_helper" && job.helper) {
          const offer = job.helper;
          setHelperOffer((current) => (current?.token === offer.token ? current : offer));
          setPhase("protected");
          return;
        }
        if (status === "error") {
          setHelperOffer(null);
          setPhase("error");
          setError(cloneFailureReason(allLogs));
          addJob({
            id: jobId,
            domain: job.hostname || run.domain,
            pages: pages || 0,
            assets: Number(job.assets) || 0,
            routes: Number(job.apiRoutes) || 0,
            elapsed: "—",
            startedAt: new Date().toLocaleTimeString("en-US"),
            status: "error",
            ...(job.outDir ? { outDir: job.outDir } : {}),
          });
          void refreshJobs();
        }
      } catch (err) {
        if (!cancelled) {
          setNotice(
            err instanceof Error
              ? `Status updates paused: ${err.message}. The clone may still be running.`
              : "Status updates paused. The clone may still be running.",
          );
        }
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    phase,
    run?.id,
    run?.domain,
    run?.pages,
    run?.fullSite,
    maxPages,
    addJob,
    refreshJobs,
    helperAllowed,
  ]);

  async function stopRunningClone() {
    if (!run?.id) return;
    setStopState("stopping");
    try {
      const { stopClone } = await import("@/lib/api");
      await stopClone(run.id);
      setNotice("Stopping the clone — saving the pages captured so far…");
    } catch (err) {
      setStopState("");
      // Already finished between the click and the request: the poll shows the result.
      if (err instanceof ApiError && err.status === 409) return;
      setNotice(
        err instanceof Error
          ? `Could not stop the clone: ${err.message}`
          : "Could not stop the clone.",
      );
    }
  }

  const onHelperUploaded = useCallback(() => {
    setHelperOffer(null);
    setProgress(90); // the helper card covered 0–90%; the server's build finishes the rest
    setRun((current) => (current ? { ...current, status: "running" } : current));
    setNotice("Page captured in your browser — Clonyfy is building the clone.");
    setPhase("running");
  }, []);

  async function start(source = url, sample = false, opts: { ignoreRobots?: boolean } = {}) {
    if (busy) return;
    // Picked pages (not for the sample buttons, which clone a demo site the usual way).
    const pages = mode === "pick" && !sample ? picked : null;
    if (mode === "pick" && !sample && (!picker || picked.length === 0)) {
      setError("Find the site's pages and tick at least one to clone.");
      return;
    }
    setError("");
    setNotice("");
    setLogTail([]);
    setCrawl([]);
    setStopState("");
    try {
      const parsed = new URL(
        /^https?:\/\//i.test(source.trim()) ? source.trim() : `https://${source.trim()}`,
      );
      if (
        !["https:", "http:"].includes(parsed.protocol) ||
        !parsed.hostname.includes(".") ||
        parsed.username ||
        parsed.password ||
        !/^[a-z0-9.-]+$/i.test(parsed.hostname)
      )
        throw new Error("url");
      const autoMode = !useMax && !pages;
      if (
        autoMode &&
        (!Number.isInteger(maxPages) ||
          maxPages < 1 ||
          maxPages > 60 ||
          !Number.isInteger(depth) ||
          depth < 1 ||
          depth > 5)
      ) {
        setError("Choose 1–60 pages and a crawl depth of 1–5.");
        return;
      }
      if (!pages) setUrl(parsed.href);
      setHelperOffer(null);
      const ignoreRobotsNow = opts.ignoreRobots === true || !respectRobots;
      const { startClone } = await import("@/lib/api");
      const job = await startClone(
        pages && picker
          ? {
              url: pages.includes(picker.siteUrl) ? picker.siteUrl : (pages[0] ?? picker.siteUrl),
              maxPages: pages.length,
              depth: 1,
              ignoreRobots: ignoreRobotsNow,
              pages,
            }
          : {
              url: parsed.href,
              maxPages: useMax ? 1 : maxPages,
              depth: useMax ? 1 : depth,
              ignoreRobots: ignoreRobotsNow,
              fullSite: useMax,
            },
      );
      setRun({
        id: job.id,
        domain: job.hostname || parsed.host,
        // For Max, show captured count (starts at 0). Otherwise keep page budget for progress %.
        pages: useMax ? 0 : pages ? pages.length : job.maxPages || maxPages,
        depth: job.depth || depth,
        respectRobots: !ignoreRobotsNow,
        fullSite: !!(job.fullSite || useMax),
        ...(job.outDir ? { outDir: job.outDir } : {}),
        ...(job.startedAt ? { startedAt: job.startedAt } : {}),
        assets: 0,
        routes: 0,
        status: "running",
      });
      setProgress(2);
      setPhase("running");
      const runningJob: CloneJob = {
        id: job.id,
        domain: job.hostname || parsed.host,
        pages: 0,
        assets: 0,
        routes: 0,
        elapsed: "0s",
        startedAt: new Date().toLocaleTimeString("en-US"),
        status: "running",
      };
      if (job.outDir) runningJob.outDir = job.outDir;
      addJob(runningJob);
      setNotice(
        useMax
          ? "Full-site Max clone started. This can take much longer than a normal capture."
          : "Clone started. You can close this tab — it keeps running.",
      );
    } catch (err) {
      if (err instanceof Error && err.message === "url") {
        setError("Enter a website address such as https://example.com.");
        return;
      }
      setError(err instanceof ApiError ? err.message : "Could not start clone. Please try again.");
    }
  }

  const withExport = async (key: string, fn: () => Promise<void>) => {
    setExportBusy(key);
    setError("");
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setError(err.message || "This export requires a paid plan.");
      } else {
        setError(err instanceof ApiError ? err.message : "Export failed.");
      }
    } finally {
      setExportBusy("");
    }
  };

  return (
    <div className="mx-auto max-w-6xl space-y-8">
      {mustUpgrade && !paywallClosed && <HardPaywall onClose={() => setPaywallClosed(true)} />}
      <header>
        <p className="eyebrow">From inspiration to your next build</p>
        <h1 className="display-lg mt-3">Clone a website.</h1>
        <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground">
          Small sites (about 3–10 pages) usually take 2–5 minutes. Closing the browser does not stop
          the clone.
        </p>
      </header>
      <HelperOnboarding />
      <form
        className="surface rounded-3xl p-5 md:p-8"
        onSubmit={(event) => {
          event.preventDefault();
          void start();
        }}
        noValidate
      >
        <label htmlFor="clone-url" className="eyebrow">
          Website URL
        </label>
        <div className="mt-4 flex flex-col gap-3 sm:flex-row">
          <div className="dashboard-search">
            <Globe size={16} className="shrink-0" />
            <input
              id="clone-url"
              value={url}
              onChange={(event) => {
                setUrl(event.target.value);
                // A different site: its page list no longer applies.
                if (picker) {
                  setPicker(null);
                  setPicked([]);
                }
              }}
              disabled={busy}
              placeholder="https://example.com"
              autoComplete="url"
              aria-describedby={error ? "clone-error" : "clone-hint"}
              aria-invalid={!!error}
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="dashboard-button bg-primary text-primary-foreground disabled:opacity-50"
          >
            <Play size={16} />
            {busy
              ? "Cloning…"
              : mode === "pick" && picked.length
                ? `Clone ${picked.length} page${picked.length === 1 ? "" : "s"}`
                : "Start clone"}
          </button>
        </div>
        <p id="clone-hint" className="mt-3 text-xs leading-relaxed text-muted-foreground">
          Clones run on our servers. Progress updates while you stay on this page; the clone
          continues if you leave.
        </p>
        <fieldset
          disabled={busy}
          className="mt-6 flex flex-wrap items-center gap-6 disabled:opacity-60"
        >
          <legend className="sr-only">Capture settings</legend>
          <div
            role="radiogroup"
            aria-label="Which pages to clone"
            className="flex rounded-xl border border-border p-1"
          >
            {(
              [
                ["auto", "Auto", "Crawl from the URL up to the page limit"],
                ["pick", "Choose pages", "Pick exactly which pages to clone"],
                ...(fullSiteAllowed
                  ? [["max", "Max", "Every discoverable page of the site (Pro)"] as const]
                  : []),
              ] as const
            ).map(([value, label, hint]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={mode === value}
                title={hint}
                onClick={() => setMode(value)}
                className={`min-h-9 rounded-lg px-3 text-sm transition-colors ${mode === value ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                {label}
              </button>
            ))}
          </div>
          {mode === "auto" && (
            <label className="flex items-center gap-3 text-sm text-muted-foreground">
              Max pages
              <input
                aria-label="Max pages"
                type="number"
                min={1}
                max={60}
                value={maxPages}
                onChange={(event) => setMaxPages(Number(event.target.value))}
                className="w-20 rounded-xl border border-border bg-transparent p-3 text-foreground disabled:cursor-not-allowed"
              />
            </label>
          )}
          {mode === "auto" && (
            <label className="flex items-center gap-3 text-sm text-muted-foreground">
              Depth
              <input
                aria-label="Depth"
                type="number"
                min={1}
                max={5}
                value={depth}
                onChange={(event) => setDepth(Number(event.target.value))}
                className="w-20 rounded-xl border border-border bg-transparent p-3 text-foreground disabled:cursor-not-allowed"
              />
            </label>
          )}
          <label className="flex min-h-11 items-center gap-3 text-sm">
            <input
              type="checkbox"
              checked={respectRobots}
              onChange={(event) => setRespectRobots(event.target.checked)}
              className="h-4 w-4 accent-white"
            />
            Respect robots.txt
          </label>
        </fieldset>
        {mode === "pick" && (
          <PagePicker
            url={url}
            limit={pickLimit}
            selected={picked}
            onSelected={setPicked}
            state={picker}
            onState={setPicker}
            disabled={busy}
          />
        )}
        {useMax && (
          <p id="clone-max-hint" className="mt-3 text-xs leading-relaxed text-muted-foreground">
            Max mode clones all discoverable same-origin pages (including locales from the sitemap).
            External apps and original site JS are not cloned.
          </p>
        )}
        {error && (
          <p id="clone-error" role="alert" className="mt-4 text-sm text-destructive">
            {error}
          </p>
        )}
        {error && ROBOTS_BLOCK.test(error) && (
          <div className="mt-3 rounded-2xl border border-border p-4 text-sm">
            <p className="leading-relaxed">
              This site&apos;s robots.txt asks crawlers to stay out. Turn off{" "}
              <strong>Respect robots.txt</strong> and the site will clone fully. Only do this if you
              have permission to copy the site.
            </p>
            <button
              type="button"
              className="dashboard-button mt-3 bg-primary text-primary-foreground"
              disabled={busy}
              onClick={() => {
                setRespectRobots(false);
                void start(url, false, { ignoreRobots: true });
              }}
            >
              <RotateCcw size={14} />
              Turn off robots.txt and clone again
            </button>
          </div>
        )}
      </form>

      {phase === "idle" && <CapturePipeline />}
      {run && phase === "protected" && helperOffer && !helperAllowed && (
        <HelperPaidNotice site={run.domain.replace(/^www\./, "")} vendor={helperOffer.vendor} />
      )}
      {run && phase === "protected" && helperOffer && helperAllowed && (
        <ProtectedSiteCard
          key={helperOffer.token}
          site={run.domain.replace(/^www\./, "")}
          vendor={helperOffer.vendor}
          url={helperOffer.url}
          jobId={run.id}
          token={helperOffer.token}
          maxPages={helperOffer.maxPages ?? 1}
          depth={helperOffer.depth ?? 1}
          onUploaded={onHelperUploaded}
        />
      )}
      {run && phase !== "idle" && phase !== "protected" && (
        <section className="space-y-6" aria-label="Cloning progress">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="eyebrow">
                {phase === "done"
                  ? "Ready to make yours"
                  : phase === "error"
                    ? "Clone failed"
                    : "Cloning in progress"}
              </p>
              <h2 className="mt-2 break-all font-display text-2xl">{run.domain}</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {busy && stopState === "confirm" && (
                <>
                  <span className="text-sm text-muted-foreground">
                    Stop now and keep the pages captured so far?
                  </span>
                  <button
                    className="dashboard-button bg-primary text-primary-foreground"
                    onClick={() => void stopRunningClone()}
                    autoFocus
                  >
                    <Square size={14} />
                    Yes, stop
                  </button>
                  <button className="dashboard-button" onClick={() => setStopState("")}>
                    Keep cloning
                  </button>
                </>
              )}
              {busy && stopState !== "confirm" && (
                <button
                  className="dashboard-button"
                  onClick={() => setStopState("confirm")}
                  disabled={stopState === "stopping"}
                >
                  {stopState === "stopping" ? (
                    <Loader2 size={14} className="animate-spin" />
                  ) : (
                    <Square size={14} />
                  )}
                  {stopState === "stopping" ? "Stopping…" : "Stop clone"}
                </button>
              )}
              {busy && stopState === "" ? (
                <button
                  className="dashboard-button"
                  onClick={() => {
                    setPhase("idle");
                    setProgress(0);
                    setNotice(
                      "Stopped watching this clone. It may still finish in the background.",
                    );
                  }}
                >
                  Stop watching
                </button>
              ) : busy ? null : (
                <button className="dashboard-button" onClick={() => void start()}>
                  <RotateCcw size={16} />
                  Run again
                </button>
              )}
            </div>
          </div>
          <CloneProgress
            domain={run.domain}
            progress={progress}
            phase={phase === "error" ? "error" : phase === "done" ? "done" : "running"}
            status={run.status}
            logTail={logTail}
            pages={run.captured || 0}
            currentUrl={currentCrawlNode(crawl)?.url}
          />
          {crawl.length > 0 && (phase === "running" || phase === "done") && (
            <SiteMap nodes={crawl} running={phase === "running"} />
          )}
          {(phase === "done" || phase === "running") && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {(
                [
                  [
                    "Pages captured",
                    phase === "done" ? run.captured || run.pages || 0 : run.captured || 0,
                    phase === "running" && !run.fullSite && run.pages ? `/ ${run.pages}` : "",
                  ],
                  ["Assets collected", run.assets || 0, ""],
                  ["API routes", run.routes || 0, ""],
                  [
                    "Capture mode",
                    run.fullSite
                      ? "Max (full site)"
                      : run.respectRobots
                        ? "Respect robots"
                        : "Ignore robots",
                    "",
                  ],
                ] as const
              ).map(([label, value, suffix]) => (
                <div key={label} className="surface rounded-2xl p-4">
                  <p className="flex items-center gap-2 text-xs text-muted-foreground">
                    {label}
                    {phase === "running" && typeof value === "number" && (
                      <span className="engine-live" aria-hidden="true" />
                    )}
                  </p>
                  <p className="mt-2 text-lg tabular-nums">
                    {typeof value === "number" ? <LiveNumber value={value} /> : value}
                    {suffix && <span className="ml-1 text-sm text-muted-foreground">{suffix}</span>}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {phase === "done" && run?.outDir && (
        <section className="surface rounded-3xl p-5 md:p-8" aria-label="Editor and exports">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
            <div>
              <p className="eyebrow">Your creative workspace</p>
              <h2 className="mt-2 font-display text-2xl">Edit, export, and publish.</h2>
            </div>
            <Link to="/dashboard/activity" className="dashboard-button">
              Open activity ↗
            </Link>
          </div>
          <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
            Preview runs your clone with the original site&apos;s interactions. Use the visual
            editor to edit the clone.
          </p>
          <iframe
            title="Clone preview"
            src={previewSrc || undefined}
            className="mb-6 h-[420px] w-full rounded-2xl border border-border bg-background"
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
          />
          <div className="flex flex-wrap gap-2">
            <Link
              to="/dashboard/editor"
              search={{ outDir: run.outDir, route: "/" }}
              className="dashboard-button bg-primary text-primary-foreground"
            >
              <Pencil size={16} />
              Open visual editor
            </Link>
            <button
              type="button"
              className="dashboard-button"
              disabled={!!exportBusy}
              onClick={() =>
                void withExport("zip", async () => {
                  setZipProgress({ pct: 1, stage: "Starting export…" });
                  try {
                    const blob = await downloadZipBlob(run.outDir!, (info) => {
                      setZipProgress({
                        pct: Math.max(1, Math.min(100, Math.round(info.progress))),
                        stage: info.stage || "Working…",
                      });
                    });
                    triggerBrowserDownload(blob, `${run.domain || "clone"}.zip`);
                    setZipProgress({ pct: 100, stage: "Complete" });
                    setNotice("ZIP downloaded.");
                  } finally {
                    setZipProgress(null);
                  }
                })
              }
            >
              <Download size={16} />
              {exportBusy === "zip" ? `ZIP ${zipProgress?.pct ?? 0}%` : "Download ZIP"}
            </button>
            {exportBusy === "zip" && zipProgress && (
              <div className="zip-export-progress w-full basis-full" aria-live="polite">
                <div className="zip-export-progress__meta">
                  <span className="zip-export-progress__stage">{zipProgress.stage}</span>
                  <span className="zip-export-progress__pct tabular-nums">{zipProgress.pct}%</span>
                </div>
                <div
                  className="zip-export-progress__track"
                  role="progressbar"
                  aria-label="ZIP export progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={zipProgress.pct}
                >
                  <div
                    className="zip-export-progress__fill"
                    style={{ width: `${zipProgress.pct}%` }}
                  />
                </div>
              </div>
            )}
            <button type="button" className="dashboard-button" onClick={() => setFigmaOpen(true)}>
              <Figma size={16} />
              Export to Figma
            </button>
            <button type="button" className="dashboard-button" onClick={() => setGithubOpen(true)}>
              <Github size={16} />
              Push to GitHub
            </button>
          </div>
          <GitHubPushDialog
            open={githubOpen}
            onOpenChange={setGithubOpen}
            outDir={run.outDir}
            domain={run.domain}
          />
          <ExportFigmaDialog
            open={figmaOpen}
            onOpenChange={setFigmaOpen}
            outDir={run.outDir}
            domain={run.domain}
          />
        </section>
      )}
      <p className="text-sm text-muted-foreground" role="status">
        {notice}
      </p>
    </div>
  );
}
