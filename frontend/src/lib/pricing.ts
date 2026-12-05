/**
 * The pricing table — the single source of truth for every surface that shows plans
 * (landing, billing, checkout, hard paywall). Rows, order and wording are the client's
 * table exactly; keep the backend plan keys and prices (server.js PLAN_PRICES) in sync.
 */
export type PlanKey = "starter" | "growth" | "unlimited";
export type BillingInterval = "monthly" | "annual";
export type PlanFeature = { label: string; included: boolean };

export type PricingPlan = {
  key: PlanKey;
  name: "Starter" | "Growth" | "Pro";
  /** USD per month on monthly billing. */
  monthly: number;
  popular: boolean;
  features: PlanFeature[];
};

const yes = (label: string): PlanFeature => ({ label, included: true });
const no = (label: string): PlanFeature => ({ label, included: false });

export const PRICING_PLANS: PricingPlan[] = [
  {
    key: "starter",
    name: "Starter",
    monthly: 18,
    popular: false,
    features: [
      yes("10 Website Clones / Month"),
      yes("Unlimited Screens"),
      yes("Code & ZIP Export"),
      yes("Visual Builder & Editor"),
      yes("Access to Templates"),
      yes("Cancel Anytime"),
      no("Cloner Extension"),
      no("Figma Export"),
      no("Private Support Access"),
    ],
  },
  {
    key: "growth",
    name: "Growth",
    monthly: 27,
    popular: true,
    features: [
      yes("30 Website Clones / Month"),
      yes("Unlimited Screens"),
      yes("Code & ZIP Export"),
      yes("Visual Builder & Editor"),
      yes("Access to Templates"),
      yes("Figma Export"),
      yes("Cloner Extension"),
      yes("API Access"),
      yes("Private Support Access"),
      yes("Cancel Anytime"),
    ],
  },
  {
    key: "unlimited",
    name: "Pro",
    monthly: 80,
    popular: false,
    features: [yes("Everything in Starter + Growth"), yes("Unlimited Website Clones")],
  },
];

/** Yearly billing: 45% off, every year (the annual plans renew at the same price). */
export const ANNUAL_DISCOUNT = 0.45;
const ANNUAL_RATE = 1 - ANNUAL_DISCOUNT;

/**
 * Whole-dollar prices only (no x.99): the yearly plan's monthly figure is rounded up,
 * and the yearly total is exactly 12 of those: 10/15/44 a month, 120/180/528 a year.
 */
export const annualPerMonth = (monthly: number) => Math.ceil(monthly * ANNUAL_RATE);
/** Yearly price: 120 / 180 / 528. Keep in sync with backend PLAN_PRICES and the Whop plans. */
export const annualTotal = (monthly: number) => annualPerMonth(monthly) * 12;

/** Checkout add-on: extra website clones, one-time, instant access. */
export const ADDON = { clones: 15, price: 20 } as const;

/** Exit offer on the hard paywall: Growth yearly, 50% off the first year, then the yearly price. */
export const DOWNSELL = { plan: "growth" as PlanKey, firstYear: 90, renewal: 180 } as const;

/** "$18" for whole dollars, "$9.50" otherwise. */
export const usd = (n: number) => (Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`);

export function pricingPlan(key: string | null | undefined): PricingPlan | undefined {
  return PRICING_PLANS.find((p) => p.key === key);
}

/** What the user pays at checkout for a plan and billing period. */
export function dueToday(plan: PricingPlan, interval: BillingInterval) {
  return interval === "annual" ? annualTotal(plan.monthly) : plan.monthly;
}
