import { Check } from "lucide-react";

export const ONBOARDING_STEPS = ["Paste a website", "Rebuild it", "Customize it", "Export it"];

/**
 * The guided onboarding's progress in one row: done steps get a check, the current one is
 * filled, the rest wait. Labels show from md up; phones see the current label only.
 * Used in the header of every onboarding step, including the full-screen editor.
 */
export function StepDots({ current }: { current: number }) {
  return (
    <ol aria-label="Onboarding steps" className="flex min-w-0 items-center gap-2 text-xs">
      {ONBOARDING_STEPS.map((label, i) => {
        const done = i < current;
        const active = i === current;
        return (
          <li
            key={label}
            aria-current={active ? "step" : undefined}
            className="flex min-w-0 items-center gap-2"
          >
            {i > 0 && (
              <span
                className={`h-px w-4 shrink-0 transition-colors sm:w-8 ${done || active ? "bg-foreground/40" : "bg-border"}`}
                aria-hidden
              />
            )}
            <span
              className={`grid h-5 w-5 shrink-0 place-items-center rounded-full border text-[10px] font-medium transition-colors ${
                active
                  ? "border-foreground bg-foreground text-background"
                  : done
                    ? "border-[var(--flow-green)]/50 bg-[var(--flow-green)]/15 text-[var(--flow-green)]"
                    : "border-border text-muted-foreground"
              }`}
            >
              {done ? <Check size={11} strokeWidth={3} /> : i + 1}
              {done && <span className="sr-only"> (done)</span>}
            </span>
            <span
              className={`truncate ${active ? "font-medium text-foreground" : "hidden text-muted-foreground md:inline"}`}
            >
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
