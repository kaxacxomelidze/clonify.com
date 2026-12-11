import { useEffect, useRef, useState } from "react";
import { Check, Globe } from "lucide-react";
import { CloneEngine } from "@/components/dashboard/clone-engine";
import { useCountUp, useReducedMotion } from "@/hooks/use-motion";

/** The clone run's stages, shown next to the live browser animation. */
export const CLONE_STAGES = [
  { title: "Connect to source", detail: "Resolve the URL and prepare a browser session.", at: 0 },
  {
    title: "Explore every page",
    detail: "Scroll through sections and discover linked pages.",
    at: 12,
  },
  {
    title: "Collect the assets",
    detail: "Gather images, type, styles and responsive details.",
    at: 40,
  },
  {
    title: "Build the starting point",
    detail: "Write captured HTML and persist for preview.",
    at: 64,
  },
  {
    title: "Prepare your workspace",
    detail: "Finalize storage so editor and exports unlock.",
    at: 84,
  },
];

export function cloneStageIndex(progress: number) {
  return CLONE_STAGES.reduce((active, item, index) => (progress >= item.at ? index : active), 0);
}

/** What the job is doing right now, per stage. Rotates only within the real current stage. */
const STAGE_STATUS: string[][] = [
  ["Resolving the address…", "Opening a browser session…", "Checking robots.txt…"],
  ["Crawling linked pages…", "Scrolling through sections…", "Reading the sitemap…"],
  ["Collecting images and fonts…", "Extracting styles…", "Capturing responsive details…"],
  ["Analyzing layout…", "Rebuilding structure and components…", "Writing captured HTML…"],
  ["Saving to storage…", "Unlocking the editor and exports…"],
];

function useElapsed(running: boolean, startedAt?: number) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    const started = startedAt || Date.now();
    setSeconds(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [running, startedAt]);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function LiveStatus({ stage, pages, saving }: { stage: number; pages: number; saving: boolean }) {
  const reduced = useReducedMotion();
  const [tick, setTick] = useState(0);
  const active = saving ? STAGE_STATUS.length - 1 : stage;
  useEffect(() => {
    setTick(0);
    if (reduced) return;
    const timer = window.setInterval(() => setTick((t) => t + 1), 2600);
    return () => window.clearInterval(timer);
  }, [active, reduced]);
  const messages = [...(STAGE_STATUS[active] ?? [])];
  // Real numbers from the job, once there are any.
  if (pages > 0 && active >= 1 && active <= 3)
    messages.push(`${pages} page${pages === 1 ? "" : "s"} captured so far…`);
  const text = messages[tick % messages.length] ?? "";
  return (
    <span key={text} className="clone-status block truncate">
      {text}
    </span>
  );
}

/** A counter that rolls up to each new real value and flashes when it changes. */
export function LiveNumber({ value, className = "" }: { value: number; className?: string }) {
  const shown = useCountUp(value);
  return (
    <span key={value} className={`${value > 0 ? "clone-stat-bump" : ""} ${className}`}>
      {shown}
    </span>
  );
}

/**
 * The clone animation used everywhere a site is being rebuilt (dashboard and onboarding):
 * the scanning browser on the left, the progress bar and stage list on the right.
 * Every moving part is driven by the real job: stage, progress, page count and log lines.
 * `compact` shows only the status card (onboarding, next to the questions).
 */
export function CloneProgress({
  domain,
  progress,
  phase,
  status,
  logTail,
  pages = 0,
  currentUrl,
  compact = false,
  startedAt,
}: {
  domain: string;
  progress: number;
  phase: "running" | "done" | "error";
  /** The server's job status ("saving" shows its own title). */
  status?: string | undefined;
  logTail?: string[] | undefined;
  /** Pages the job has captured so far (feeds the live status line). */
  pages?: number | undefined;
  /** The page being captured right now (from the job log). */
  currentUrl?: string | undefined;
  /** Only the status card, with the site in its header; no animation, no log. */
  compact?: boolean;
  /** When the run started (ms), so the elapsed time survives a re-mount. */
  startedAt?: number | undefined;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(progress)));
  const stage = status === "saving" ? CLONE_STAGES.length - 1 : cloneStageIndex(pct);
  const busy = phase === "running";
  const panel = (
    <StatusPanel
      domain={domain}
      pct={pct}
      stage={stage}
      phase={phase}
      status={status}
      logTail={compact ? undefined : logTail}
      pages={pages}
      compact={compact}
      startedAt={startedAt}
    />
  );
  if (compact) return panel;
  return (
    <div className="demo-process-grid">
      <CloneEngine
        domain={domain}
        running={busy}
        stage={stage}
        progress={pct}
        currentUrl={busy ? currentUrl : undefined}
      />
      {panel}
    </div>
  );
}

function StatusPanel({
  domain,
  pct,
  stage,
  phase,
  status,
  logTail,
  pages,
  compact,
  startedAt,
}: {
  domain: string;
  pct: number;
  stage: number;
  phase: "running" | "done" | "error";
  status?: string | undefined;
  logTail?: string[] | undefined;
  pages: number;
  compact: boolean;
  startedAt?: number | undefined;
}) {
  const busy = phase === "running";
  const shownPct = useCountUp(pct, 800);
  const elapsed = useElapsed(busy, startedAt);
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logTail]);
  const title =
    phase === "error"
      ? "Failed"
      : phase === "done"
        ? "Capture complete"
        : status === "saving"
          ? "Saving to storage…"
          : "Building your starting point";
  return (
    <div className={compact ? "flow-card p-5 sm:p-6" : "surface rounded-3xl p-5 md:p-6"}>
      {compact && (
        <div className="mb-5 flex items-center gap-3 border-b border-border pb-4">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-border text-muted-foreground">
            <Globe size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{domain}</p>
            <p className="text-xs text-muted-foreground">{title}</p>
          </div>
          {busy && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
              <span className="engine-live" aria-hidden="true" /> Live
            </span>
          )}
        </div>
      )}
      <div className={`flex items-center justify-between gap-4 ${compact ? "mb-3" : "mb-5"}`}>
        {compact ? (
          <span className="text-xs text-muted-foreground">Progress</span>
        ) : (
          <h3 className={`text-sm ${busy ? "clone-shimmer-text" : ""}`}>{title}</h3>
        )}
        <span className="text-sm tabular-nums">{shownPct}%</span>
      </div>
      <div
        role="progressbar"
        aria-label="Clone progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-1 overflow-hidden rounded-full bg-accent"
      >
        <div
          className="clone-bar-fill h-full bg-primary"
          data-running={String(busy)}
          style={{ width: `${Math.max(pct, busy ? 2 : 0)}%` }}
        />
      </div>
      {busy && (
        <div
          className="mt-3 flex items-center justify-between gap-3 text-xs text-muted-foreground"
          aria-live="polite"
        >
          <span className="flex min-w-0 items-center gap-2">
            {!compact && <span className="engine-live shrink-0" aria-hidden="true" />}
            <LiveStatus stage={stage} pages={pages} saving={status === "saving"} />
          </span>
          <span className="shrink-0 tabular-nums" aria-label={`Elapsed ${elapsed}`}>
            {elapsed}
          </span>
        </div>
      )}
      <ol className={compact ? "mt-5 space-y-3.5" : "mt-6 space-y-5"}>
        {CLONE_STAGES.map((item, i) => {
          const done = i < stage || phase === "done";
          const active = stage === i && busy;
          return (
            <li
              key={item.title}
              className={`flex gap-3 ${compact ? "items-center" : ""}`}
              aria-current={active ? "step" : undefined}
            >
              <span
                className={`relative grid shrink-0 place-items-center rounded-full border transition-colors duration-500 ${compact ? "h-5 w-5 text-[10px]" : "h-7 w-7 text-xs"} ${done ? "border-border bg-primary text-primary-foreground" : active ? "border-foreground/40 text-foreground" : "border-border text-muted-foreground"}`}
              >
                {done ? (
                  <Check key="done" size={compact ? 11 : 14} className="clone-step-done" />
                ) : compact ? (
                  i + 1
                ) : (
                  `0${i + 1}`
                )}
                {active && <span className="clone-step-ring" aria-hidden="true" />}
              </span>
              <div className="min-w-0">
                <p
                  className={`text-sm transition-colors duration-500 ${stage < i && !done ? "text-muted-foreground" : ""} ${active ? "clone-shimmer-text" : ""}`}
                >
                  {item.title}
                </p>
                {!compact && (
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {item.detail}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {logTail && logTail.length > 0 && (
        <pre
          ref={logRef}
          className="mt-6 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-background p-3 text-[11px] leading-relaxed text-muted-foreground"
        >
          {logTail.map((line, i) => (
            <div
              key={`${logTail.length - i}:${line}`}
              className={i === logTail.length - 1 && busy ? "clone-log-new" : undefined}
            >
              {line}
              {i === logTail.length - 1 && busy && (
                <span className="clone-caret" aria-hidden="true" />
              )}
            </div>
          ))}
        </pre>
      )}
    </div>
  );
}
