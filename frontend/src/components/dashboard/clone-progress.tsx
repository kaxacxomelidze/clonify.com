import { useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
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

function useElapsed(running: boolean) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    setSeconds(0);
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [running]);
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
 */
export function CloneProgress({
  domain,
  progress,
  phase,
  status,
  logTail,
  pages = 0,
  currentUrl,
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
}) {
  const pct = Math.max(0, Math.min(100, Math.round(progress)));
  const stage = status === "saving" ? CLONE_STAGES.length - 1 : cloneStageIndex(pct);
  const busy = phase === "running";
  const shownPct = useCountUp(pct, 800);
  const elapsed = useElapsed(busy);
  const logRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logTail]);
  return (
    <div className="demo-process-grid">
      <CloneEngine
        domain={domain}
        running={busy}
        stage={stage}
        progress={pct}
        currentUrl={busy ? currentUrl : undefined}
      />
      <div className="surface rounded-3xl p-5 md:p-6">
        <div className="mb-5 flex items-center justify-between gap-4">
          <h3 className={`text-sm ${busy ? "clone-shimmer-text" : ""}`}>
            {phase === "error"
              ? "Failed"
              : phase === "done"
                ? "Capture complete"
                : status === "saving"
                  ? "Saving to storage…"
                  : "Building your starting point"}
          </h3>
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
              <span className="engine-live shrink-0" aria-hidden="true" />
              <LiveStatus stage={stage} pages={pages} saving={status === "saving"} />
            </span>
            <span className="shrink-0 tabular-nums" aria-label={`Elapsed ${elapsed}`}>
              {elapsed}
            </span>
          </div>
        )}
        <ol className="mt-6 space-y-5">
          {CLONE_STAGES.map((item, i) => {
            const done = i < stage || phase === "done";
            const active = stage === i && busy;
            return (
              <li
                key={item.title}
                className="flex gap-3"
                aria-current={active ? "step" : undefined}
              >
                <span
                  className={`relative grid h-7 w-7 shrink-0 place-items-center rounded-full border text-xs transition-colors duration-500 ${done ? "border-border bg-primary text-primary-foreground" : active ? "border-foreground/40 text-foreground" : "border-border text-muted-foreground"}`}
                >
                  {done ? <Check key="done" size={14} className="clone-step-done" /> : `0${i + 1}`}
                  {active && <span className="clone-step-ring" aria-hidden="true" />}
                </span>
                <div>
                  <p
                    className={`text-sm transition-colors duration-500 ${stage < i ? "text-muted-foreground" : ""} ${active ? "clone-shimmer-text" : ""}`}
                  >
                    {item.title}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {item.detail}
                  </p>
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
    </div>
  );
}
