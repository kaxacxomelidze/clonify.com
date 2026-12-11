import { useEffect, useRef, useState, type ComponentType } from "react";
import {
  ArrowLeft,
  Banknote,
  Briefcase,
  Building2,
  Check,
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
  const advancing = useRef<number | null>(null);
  const q = QUESTIONS[index]!;

  useEffect(
    () => () => {
      if (advancing.current) window.clearTimeout(advancing.current);
    },
    [],
  );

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

  /** One click per question: show the pick briefly, then move on. */
  function pick(id: string) {
    if (advancing.current) return;
    setChoice(id);
    advancing.current = window.setTimeout(() => {
      advancing.current = null;
      next(id);
    }, 260);
  }

  function back() {
    if (advancing.current || index === 0) return;
    setChoice(null);
    setIndex(index - 1);
  }

  return (
    <div className="flow-card p-6 sm:p-7">
      <div className="flex items-center justify-between gap-4">
        <span className="flow-kicker">
          Question {index + 1} of {QUESTIONS.length}
        </span>
        <div className="flex gap-1" aria-hidden="true">
          {QUESTIONS.map((item, i) => (
            <span
              key={item.key}
              className={cn(
                "h-1 w-6 rounded-full transition-colors duration-300",
                i <= index ? "bg-foreground" : "bg-foreground/15",
              )}
            />
          ))}
        </div>
      </div>
      <div key={q.key} className="flow-question-in">
        <h2 className="mt-5 font-display text-xl font-medium tracking-[-0.02em] sm:text-2xl">
          {q.title}
        </h2>
        {q.subtitle && <p className="mt-1 text-sm text-muted-foreground">{q.subtitle}</p>}
        <div role="radiogroup" aria-label={q.title} className="mt-5 grid gap-2">
          {q.options.map((o) => {
            const Icon = o.icon;
            const active = choice === o.id;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => pick(o.id)}
                className="flow-option"
              >
                <span className="flow-option-icon">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="flex-1 font-medium">{o.label}</span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "grid h-5 w-5 shrink-0 place-items-center rounded-full border transition-colors",
                    active
                      ? "border-[var(--flow-green)] bg-[var(--flow-green)] text-black"
                      : "border-muted-foreground/40",
                  )}
                >
                  {active && <Check className="h-3 w-3" strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="mt-5 flex items-center justify-between text-xs">
        <button
          type="button"
          onClick={back}
          disabled={index === 0}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:text-foreground disabled:invisible"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back
        </button>
        <button
          type="button"
          onClick={() => next(null)}
          className="rounded-md px-2 py-1.5 text-muted-foreground transition-colors hover:text-foreground"
        >
          Skip question
        </button>
      </div>
    </div>
  );
}
