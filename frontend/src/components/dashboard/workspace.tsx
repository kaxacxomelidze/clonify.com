import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { CLONES, type CloneJob, type CloneStatus } from "./data";
import { fetchOutputs, type OutputItem } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";

const STORAGE_KEY = "clonyfy-demo-captures-v1";
const WorkspaceContext = createContext<{
  jobs: CloneJob[];
  addJob: (job: CloneJob) => void;
  refreshJobs: () => Promise<void>;
}>({
  jobs: [],
  addJob: () => {},
  refreshJobs: async () => {},
});

function mapOutput(item: OutputItem): CloneJob {
  let domain = item.name || "site";
  try {
    if (item.targetOrigin && /^https?:\/\//i.test(item.targetOrigin)) {
      domain = new URL(item.targetOrigin).host;
    } else if (item.targetOrigin && !item.targetOrigin.startsWith("builder:")) {
      domain = item.targetOrigin;
    }
  } catch {
    /* keep name */
  }
  const statusRaw = String(item.status || "done").toLowerCase();
  const status: CloneStatus =
    statusRaw === "running" || statusRaw === "queued" || statusRaw === "saving"
      ? statusRaw === "saving"
        ? "running"
        : statusRaw
      : statusRaw === "needs_helper"
        ? "waiting"
        : statusRaw === "error" || statusRaw === "failed"
          ? "error"
          : "done";
  return {
    id: String(item.id || item.dir),
    domain,
    pages: Number(item.pages) || 0,
    assets: Number(item.assets) || 0,
    routes: Number(item.apiRoutes) || 0,
    status,
    startedAt: (item.startedAt || item.capturedAt)
      ? new Date(String(item.startedAt || item.capturedAt)).toLocaleTimeString("en-US")
      : "",
    elapsed:
      status === "running"
        ? elapsedSince(item.startedAt || item.capturedAt)
        : item.startedAt && item.completedAt
          ? elapsedSince(item.startedAt, item.completedAt)
          : "—",
    ...(item.capturedAt ? { capturedAt: item.capturedAt } : {}),
    ...(item.dir ? { outDir: item.dir } : {}),
  };
}

/** Time from `iso` until `until` (or now), as "42s" / "3m 07s" / "1h 04m". */
function elapsedSince(iso?: string | null, until?: string | null) {
  if (!iso) return "—";
  const end = until ? new Date(until).getTime() : Date.now();
  const ms = end - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min >= 60) return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, "0")}m`;
  const rem = sec % 60;
  return `${min}m ${String(rem).padStart(2, "0")}s`;
}

export function DashboardWorkspace({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useAuth();
  const [jobs, setJobs] = useState<CloneJob[]>([]);

  const refreshJobs = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const outputs = await fetchOutputs(80);
      setJobs(outputs.map(mapOutput));
    } catch {
      /* Keep current list if refresh fails. */
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) {
      setJobs([]);
      return;
    }
    void refreshJobs();
  }, [isAuthenticated, refreshJobs]);

  // Keep running captures (pages, elapsed, final status) live in the list/details view.
  const hasRunningJob = jobs.some((job) => job.status === "running" || job.status === "queued");
  useEffect(() => {
    if (!isAuthenticated || !hasRunningJob) return;
    const timer = window.setInterval(() => void refreshJobs(), 5000);
    return () => window.clearInterval(timer);
  }, [isAuthenticated, hasRunningJob, refreshJobs]);

  // Tasks and the calendar were removed from the product: drop their saved demo data.
  useEffect(() => {
    try {
      localStorage.removeItem("clonyfy-demo-tasks-v1");
      localStorage.removeItem("clonyfy-team-members");
    } catch {
      /* Storage is optional. */
    }
  }, []);

  const addJob = useCallback((job: CloneJob) => {
    setJobs((current) => {
      const next = [job, ...current.filter((item) => item.id !== job.id)];
      try {
        localStorage.setItem(
          STORAGE_KEY,
          JSON.stringify(
            next.filter((item) => !CLONES.some((seed) => seed.id === item.id)).slice(0, 30),
          ),
        );
      } catch {
        /* The in-memory workspace remains usable. */
      }
      return next;
    });
  }, []);
  return (
    <WorkspaceContext.Provider value={{ jobs, addJob, refreshJobs }}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useDashboardWorkspace() {
  return useContext(WorkspaceContext);
}

export { elapsedSince };
