# Funnel tracking and Mixpanel

Every funnel event is stored in Clonyfy's own database (`events` table), which feeds the
**/admin** dashboard. When `MIXPANEL_TOKEN` is set, every event is also sent to Mixpanel.

## Events

The browser sends these events to `POST /api/track`, and the backend relays them:

| Event | When |
|---|---|
| `landing_view` | Landing page opened |
| `signup_view` | Sign-up page opened |
| `onboarding_started` | Guided onboarding (`/start`) opened by a free account |
| `onboarding_question_1` | "What are you using Clonyfy for?" answered or skipped (`answer`) |
| `onboarding_question_2` | "What's your experience with building websites?" answered or skipped |
| `onboarding_question_3` | "What kind of website do you want to create?" answered or skipped |
| `onboarding_completed` | User finished customizing and clicked **Export** |
| `paywall_viewed` | Paywall shown (`source` = `onboarding_export`, `editor_export`, …) |
| `purchase_view` | Checkout page opened |
| `downsell_viewed` | Exit offer (50% off Growth yearly) shown when leaving the paywall's tab |
| `checkout_started` | Whop checkout created for a plan (`plan`, `interval`, `source`), or the exit offer |

The server records these events itself, so they cannot be faked or double counted:

| Event | When |
|---|---|
| `signup_completed` | Account created: email (`method: email`), Google or GitHub |
| `purchase_completed` | Whop confirmed the first payment of a plan (`plan`, `interval`, `amount`, `offer`), or the add-on (`product: addon_clones15`) |
| `subscription_renewed` | Whop confirmed a renewal payment |
| `churn` | Subscriber cancelled (in Clonyfy or on Whop); access runs to the period end |
| `churn_reverted` | Cancellation undone before the period ended |
| `subscription_ended` | Whop ended the membership (access removed) |

## Identity

- Before sign-up, events carry the browser's anonymous id.
- After sign-up, events carry the user id as `distinct_id`, plus `$device_id` (the anonymous
  id) and `$user_id`. With Mixpanel's Simplified ID Merge, the visitor's pre-signup and
  post-signup activity merges into one person.
- New accounts and new purchases also set the Mixpanel profile: name, email and plan.

## Setup

1. Create a Mixpanel project. US data residency works as is; for an EU project also set
   `MIXPANEL_API_HOST=https://api-eu.mixpanel.com` (EU projects only accept that host).
2. Project settings → copy the **Project Token**, then set `MIXPANEL_TOKEN=<token>` in
   `backend/.env.production`.
3. In the project settings, make sure **Simplified ID Merge** is on (the default for new
   projects).
4. Restart the backend.
5. Create a Funnel report with the client's steps, in order:
   1. Landing page views: `landing_view`
   2. Sign-ups: `signup_completed`
   3. Onboarding started: `onboarding_started`, then `onboarding_question_1`,
      `onboarding_question_2`, `onboarding_question_3`
   4. Paywall reached: `paywall_viewed`
   5. Paying customer: `purchase_completed` (filter `product` = `plan` to leave out add-on purchases)

   6. Churn: an Insights report on `churn`, broken down by `plan`.

The token is a project identifier, not a secret, but keep it in the env file rather than in
code.
