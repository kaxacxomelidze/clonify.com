import { useState, type ComponentType } from "react";
import {
  ArrowRight,
  Banknote,
  Briefcase,
  Building2,
  Cloud,
  Code2,
  Globe,
  LayoutTemplate,
  MousePointerClick,
  Palette,
  Rocket,
  ShoppingCart,
  Sparkles,
  Sprout,
  User,
} from "lucide-react";
import { track } from "@/lib/api";
import { cn } from "@/lib/utils";

type Option = { id: string; label: string; icon: ComponentType<{ className?: string }> };
type Question = {
  event: "onboarding_question_1" | "onboarding_question_2" | "onboarding_question_3";
  key: "use_case" | "experience" | "site_type";
  title: string;
  subtitle?: string;
  options: Option[];
};

/** Asked while the clone runs (the client's 3 questions); every answer goes to the funnel. */
const QUESTIONS: Question[] = [
  {
    event: "onboarding_question_1",
    key: "use_case",
    title: "What are you using Clonyfy for?",
    subtitle: "Let's personalize your experience.",
    options: [
      { id: "client_websites", label: "Building websites for clients", icon: Briefcase },
      { id: "own_business", label: "Launching my own business", icon: Rocket },
      { id: "make_money", label: "Making money online", icon: Banknote },
      { id: "rebuild_existing", label: "Rebuilding my existing website", icon: Globe },
      { id: "exploring", label: "Exploring and experimenting", icon: Sparkles },
    ],
  },
  {
    event: "onboarding_question_2",
    key: "experience",
    title: "What's your experience with building websites?",
    options: [
      { id: "beginner", label: "Complete beginner", icon: Sprout },
      { id: "no_code", label: "I use no-code tools", icon: MousePointerClick },
      { id: "designer", label: "I'm a designer", icon: Palette },
      { id: "developer", label: "I'm a developer", icon: Code2 },
    ],
  },
  {
    event: "onboarding_question_3",
    key: "site_type",
    title: "What kind of website do you want to create?",
    options: [
      { id: "landing_page", label: "Landing page", icon: LayoutTemplate },
      { id: "ecommerce", label: "E-commerce website", icon: ShoppingCart },
      { id: "business", label: "Business website", icon: Building2 },
      { id: "portfolio", label: "Personal portfolio", icon: User },
      { id: "saas", label: "SaaS website", icon: Cloud },
      { id: "other", label: "Something else", icon: Globe },
    ],
  },
];

const STORAGE_KEY = "clonyfy_onboarding_answers";

/** True once all three were answered or skipped in this browser. */
export function onboardingQuestionsDone(): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as { done?: boolean };
    return !!saved.done;
  } catch {
    return false;
  }
}

export function OnboardingQuestions({ onDone }: { onDone: () => void }) {
  const [index, setIndex] = useState(0);
  const [choice, setChoice] = useState<string | null>(null);
  const q = QUESTIONS[index]!;

  function next(answer: string | null) {
    track(q.event, { question: q.key, answer: answer ?? "skipped", skipped: !answer }, false);
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as Record<
        string,
        unknown
      >;
      saved[q.key] = answer ?? "skipped";
      if (index === QUESTIONS.length - 1) saved["done"] = true;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      /* storage is optional */
    }
    setChoice(null);
    if (index === QUESTIONS.length - 1) onDone();
    else setIndex(index + 1);
  }

  return (
    <div className="rounded-2xl border border-border bg-accent/10 p-5 sm:p-6">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          Personalization · {index + 1} of {QUESTIONS.length}
        </span>
        <span className="tabular-nums">{Math.round(((index + 1) / QUESTIONS.length) * 100)}%</span>
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-accent">
        <div
          className="h-full rounded-full bg-foreground transition-[width] duration-500"
          style={{ width: `${((index + 1) / QUESTIONS.length) * 100}%` }}
        />
      </div>
      <h2 className="mt-5 text-xl font-semibold tracking-tight sm:text-2xl">{q.title}</h2>
      {q.subtitle && <p className="mt-1 text-sm text-muted-foreground">{q.subtitle}</p>}
      <div role="radiogroup" aria-label={q.title} className="mt-5 space-y-2">
        {q.options.map((o) => {
          const Icon = o.icon;
          const active = choice === o.id;
          return (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setChoice(o.id)}
              className={cn(
                "flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left text-sm transition-colors",
                active
                  ? "border-foreground/70 bg-accent/60"
                  : "border-border hover:border-foreground/30 hover:bg-accent/30",
              )}
            >
              <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="flex-1 font-medium">{o.label}</span>
              <span
                aria-hidden="true"
                className={cn(
                  "grid h-4 w-4 shrink-0 place-items-center rounded-full border",
                  active ? "border-foreground" : "border-muted-foreground/60",
                )}
              >
                {active && <span className="h-2 w-2 rounded-full bg-foreground" />}
              </span>
            </button>
          );
        })}
      </div>
      <button
        type="button"
        disabled={!choice}
        onClick={() => next(choice)}
        className="mt-5 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-foreground text-sm font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-40"
      >
        Continue <ArrowRight className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={() => next(null)}
        className="mt-2 block w-full py-2 text-center text-xs text-muted-foreground hover:text-foreground"
      >
        Skip
      </button>
    </div>
  );
}
