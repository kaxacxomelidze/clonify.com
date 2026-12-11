# Whop setup (payments)

Clonyfy sells through Whop. Each plan must be its **own Whop product**, because Whop allows
one membership per product: plans that share a product block upgrades. Set every product to
**hidden**, so it can only be bought from Clonyfy, where the buyer's account is known.

## 1. Products and prices

Create these products in Whop. Do it in sandbox first, then in production. Prices are whole
dollars (no x.99). Yearly is 45% off, rounded up to a whole monthly figure, times 12; the
website shows it as a monthly price. These must match `PLAN_PRICES` in `server.js` and
`frontend/src/lib/pricing.ts`, or buyers are charged a different amount than they were shown.

| Product | Variant | Billing | Price | Env var |
|---|---|---|---|---|
| Clonyfy Starter | Monthly | renewal, every 30 days | $18 | `WHOP_PLAN_STARTER_MONTHLY` |
| Clonyfy Starter | Yearly | renewal, every 365 days | $120 | `WHOP_PLAN_STARTER_ANNUAL` |
| Clonyfy Growth | Monthly | renewal, every 30 days | $27 | `WHOP_PLAN_GROWTH_MONTHLY` |
| Clonyfy Growth | Yearly | renewal, every 365 days | $180 | `WHOP_PLAN_GROWTH_ANNUAL` |
| Clonyfy Pro | Monthly | renewal, every 30 days | $80 | `WHOP_PLAN_PRO_MONTHLY` |
| Clonyfy Pro | Yearly | renewal, every 365 days | $528 | `WHOP_PLAN_PRO_ANNUAL` |
| Extra Website Clones | One-time | one_time | $20 | `WHOP_PLAN_ADDON_CLONES15` |

If the top product is still called "Scale" in Whop, rename it to **Clonyfy Pro**: buyers see
Whop's product name on the checkout. The old `WHOP_PLAN_SCALE_*` env names still work.

### Plan + add-on in one payment

On checkout the buyer can add +15 website clones ($20) to Starter or Growth. Plan and
add-on are paid in **one** Whop payment, through a second variant of the same plan:

| Product | Variant | Billing | Price | Env var |
|---|---|---|---|---|
| Clonyfy Starter | Monthly + clones | renewal, every 30 days | `initial_price` 20, `renewal_price` 18 | `WHOP_PLAN_STARTER_MONTHLY_ADDON` |
| Clonyfy Starter | Yearly + clones | renewal, every 365 days | `initial_price` 20, `renewal_price` 120 | `WHOP_PLAN_STARTER_ANNUAL_ADDON` |
| Clonyfy Growth | Monthly + clones | renewal, every 30 days | `initial_price` 20, `renewal_price` 27 | `WHOP_PLAN_GROWTH_MONTHLY_ADDON` |
| Clonyfy Growth | Yearly + clones | renewal, every 365 days | `initial_price` 20, `renewal_price` 180 | `WHOP_PLAN_GROWTH_ANNUAL_ADDON` |

Whop charges `initial_price` on top of the first `renewal_price` (Starter monthly: $38
today, then $18/month). The webhook grants the +15 clones with that first payment. The
add-on card shows only when all four are set.

### The exit offer (downsell)

When a visitor on the paywall tries to leave the browser tab, the paywall shows: "$90 billed
today for the first year. Renews at $180 unless canceled." The paywall's own X only closes it.

The offer is the normal Growth yearly plan with a Whop promo code applied at checkout:

1. Whop → your company → Promo codes → create a code, for example `CLONYFY50`.
2. Discount **50%**, only for the **Clonyfy Growth – Yearly** plan, applied to the **first
   payment only** (so it renews at the full $180).
3. Set `WHOP_DOWNSELL_PROMO=CLONYFY50` and restart the backend.

The offer shows only when `WHOP_DOWNSELL_PROMO` and `WHOP_PLAN_GROWTH_ANNUAL` are set
(`downsell_enabled` in `GET /api/public-config`). The backend refuses a second exit-offer
purchase on the same account (`downsell_used`).

### Retired prices

If members still renew on old plan ids, map them so renewals keep working:
`WHOP_LEGACY_PLANS=plan_old1:starter,plan_old2:growth:annual`.

## 2. API key and webhook

1. Whop dashboard → Developer → create a company API key and set it as `WHOP_API_KEY`. The key
   needs these scopes:
   - checkout configurations (create);
   - memberships (read and cancel);
   - payments (read).
2. Developer → Webhooks → add `https://clonyfy.com/api/whop/webhook` and subscribe to:
   - `membership.activated`
   - `membership.deactivated`
   - `membership.cancel_at_period_end_changed`
   - `payment.succeeded`
   - `payment.failed`

   Copy the `ws_…` secret into `WHOP_WEBHOOK_SECRET`.
3. Optional: if the key was created on a newer Whop API version and payloads look different,
   set `WHOP_API_VERSION_DATE` to the version the code was written against. The webhook
   parser already accepts both field shapes, `plan.id` and `variant_id`.

Restart the API after changing env vars: `docker compose up -d --build backend`.

## 3. What happens on a purchase

1. The paywall or pricing page opens `/checkout`. The embedded Whop form is created by
   `POST /api/payments/whop/checkout`, which records a **pending** payment row.
2. Whop sends `payment.succeeded`. The row becomes **confirmed** and the plan is granted. The
   server records `purchase_completed` in the funnel and in Mixpanel.
3. The buyer is sent back to where they were (`returnPath`, e.g. `/start?step=unlocked…`). That
   page calls `POST /api/payments/whop/sync`, so access is granted even before the webhook
   arrives.

Webhooks are idempotent:
- A payment that is already confirmed is skipped.
- A payment that first failed and then succeeded on Whop's retry upgrades its existing row.
- The +15 clones add-on is credited exactly once.

The daily dunning job never downgrades a member that Whop still reports as active,
trialing or past_due. Whop ends access with `membership.deactivated`.

## 4. Test it end to end

1. In Whop sandbox (or production with a 100% promo code), buy Starter monthly from the
   onboarding paywall. Check that:
   - you land on "Export is unlocked";
   - Billing shows Starter;
   - Admin → Payments shows a confirmed row.
2. Buy the add-on on `/checkout`. Credits go up by 15, exactly once. Replay the webhook from
   Whop's dashboard: credits stay the same.
3. Close the paywall with X and buy the exit offer. You should be charged $161.94 and get the
   Growth plan on yearly billing. Try the offer again: it must be refused.
4. Cancel from Billing. Admin → Overview → "Churn (30 days)" goes up, and the user keeps
   access until the period ends.
