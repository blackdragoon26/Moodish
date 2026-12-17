# Moodish Team Lunch: Product Plan

## The bet

Make Moodish the **team lunch that proves it fits everyone**.

Solo mood picks are crowded. Swiggy WhatToEat, Zomato AI and many apps already do mood-to-meal for one person. Group tools exist too, but most only poll on a restaurant or collect a form in a group chat.

Moodish already has the one thing others lack: a plan that shows **who gets what**, **who is not covered**, and **why**. We make that proof the product.

## Who it is for

- Office managers and team leads in India who order lunch for 4 to 50 people.
- Teams with mixed food modes, Jain or vegan rules, allergies, and per-person budgets.
- The person who today spends 30 minutes on WhatsApp and a spreadsheet.

## One-line promise

> Say the budget. Send one link. Get a plan that shows every person is covered, or says exactly who is not.

## What we keep, what we stop

**Keep:** team sessions, private preferences, deterministic ranking, AI summary with a visible trace, cart preview with no automatic order, Slack / Teams / Discord adapters.

**Stop competing on:** solo mood chat, restaurant discovery, real checkout. Swiggy owns checkout. We are the decision and proof layer before Swiggy.

## The five pillars

### 1. Coverage board is the hero

Today per-person coverage is buried inside each option card. Make it the main screen.

- One row per teammate: request, hard rules, matched dish, status.
- Status is one of **Covered** (a meal that fits the craving), **Needs a swap**, **Instamart only** (a snack or drink matched, not a full meal), **No reply yet**, or **No safe match**.
- Only real meal matches count in the headline. Do not count Instamart-only matches or default servings for people who did not reply. Example: `4 of 6 covered · 1 needs a swap · 1 no reply`.
- Public views stay aggregate only. The full board is for the host, assigned managers, and the person themselves.

### 2. Real options to choose from

Today every option is a full-coverage attempt, so voting often has only one option. Give the manager and team 2 to 3 plans with real trade-offs, for example **Cheapest**, **One kitchen**, and **Best match**. `team_vote` only makes sense when there is more than one real choice.

### 3. "Make it fit" swaps

Each uncovered person gets 1 to 2 concrete fixes.

- Swap one dish in the same restaurant. Show the small cost change, for example `+ ₹40`.
- Add a second cart when one kitchen cannot cover a hard rule.
- Show the outcome before apply: `After this swap: 6 of 6 covered`.
- All swaps come from deterministic code against real menu data. The AI only writes the sentence that explains it.
- The server creates a new frozen plan version when a swap applies. The old plan stays in the audit log. Cart confirmation re-checks every hard rule on the server, never in the browser.

### 4. Rule receipt that is safe to share

A plain-language list the manager can forward or screenshot.

- Hard rules checked per person: veg / non-veg, Jain, vegan, allergy, maximum budget.
- Each line is pass or fail, with the dish that satisfies it.
- It is separate from the AI summary, so no one has to trust the model.
- **Copy plan summary** has two modes. **Team-safe** (default) hides names, allergies and diet rules and shows only totals and coverage. **Manager copy** keeps the full receipt.

### 5. Recurring team profile

Make the second lunch one click.

- Save a team: names, food modes, rules, allergies, usual budget, usual headcount.
- **Lunch for the team** starts a session with the saved roster already invited.
- This needs real login (Google or Swiggy), because demo sessions do not identify a person. Ship this only after at least one real login is on in production.
- Treat allergies and diet rules as sensitive data: ask for consent on save, encrypt at rest, set a retention limit, and let the manager delete a team. Follow India's DPDP Act rules.

### 6. Works inside the tools teams already use

- **Slack:** `/moodish team lunch` posts progress and the team-safe receipt in the channel. Each person gets a private modal for their own preferences. The manager opens the coverage board from a protected link.
- Slack modals only work for people in the same Slack workspace. People without Slack still need the link or passcode page.
- Slack must answer within 3 seconds, so preference collection and ranking run as background work and update the message later.
- Same pattern for Teams and Discord via the existing adapters.
- The web app is the full board. Chat apps are the fast path.

## Phased roadmap

### Phase 1: Proof (2 weeks)

Goal: a manager sees the proof, compares real choices, and fixes a gap in the same screen.

- Redesign the enterprise result view around the coverage board, with strict status labels. Stop counting Instamart-only matches and unanswered defaults as covered in the headline.
- Return 2 to 3 plans with real trade-offs (cheapest, one kitchen, best match) so `team_vote` has a real choice.
- Add swap suggestions to the group rank response. Each suggestion lists the person, the dish change, the new cost, and the new coverage count.
- Add **Apply swap** that creates a frozen plan version before the creator confirms. Server re-checks all hard rules at confirm time.
- Add the **Rule receipt** panel and **Copy plan summary** with team-safe and manager modes.
- Keep all fixture and group-session tests green. Add tests for swap suggestions, coverage counts, plan versions, and that team-safe copy never contains allergies or names.

Files touched: `services/agent/src/group-service.mjs`, `services/agent/src/recommender.mjs`, `apps/web/public/app.js`, `apps/web/public/styles.css`, `apps/web/public/index.html`, `tests/group-session.test.mjs`.

### Phase 2: Repeat use (2 to 3 weeks)

Goal: the second lunch starts in one click.

- Add a saved team store (Postgres table, encrypted private fields, consent flag, delete action, process-memory fallback for fixture mode).
- Add **Save this team** after a confirmed cart, and **Lunch for this team** on the enterprise home. Needs a real login in production.
- Add a read-only plan link for the team channel (aggregate only, no allergy details).
- Add a **Repeat last lunch** shortcut in meal memory.

### Phase 3: Channel proof (2 to 3 weeks)

Goal: the proof arrives where the team already talks.

- Slack: show progress and the team-safe receipt in the channel, and send each member a private preference modal. Keep the link and passcode path for people not in Slack.
- Answer Slack slash commands within 3 seconds and post the result later.
- Manager button opens the coverage board with platform identity binding, as today.
- Demo script for a live demo uses Slack first, web second.

### Phase 4: Pilot (4 weeks)

- Run 5 to 10 real office lunches with one team.
- Compare against a simple baseline: the same team's current WhatsApp or form process.
- Measure the numbers below and keep only what the team used.

### Native apps

Do not build the coverage board in iOS and Flutter in Phase 1. They keep the current group flow. Add the read-only plan link to them later. Web and chat adapters lead.

### Open questions to settle before coding

- Which decision mode is the default: manager decides, team votes, or automatic?
- Who pays? The customer is likely the company, not the individual. Swiggy MCP access is still pending, so do not build revenue on it yet.
- What happens if Swiggy adds group coverage to its own app? Our answer is the private preference flow, the rule receipt, and workplace channels. Say this out loud in the pitch.
- Which one pilot team or company will try Phase 4?

## What we do not build

- Solo mood chat feature race with Swiggy WhatToEat.
- Checkout or automatic ordering. Cart preview stays the last step.
- A new mobile feature set for this plan. Web and chat adapters first.
- Restaurant discovery or table booking.

## Success measures

- Time from opening the lunch page to a confirmed preview: under 2 minutes. Record a baseline before Phase 1 and use telemetry for the real number.
- Share of plans with either full coverage or an accepted swap: target above 80%.
- Share of managers who use **Copy plan summary**: tracked because it shows the proof is useful outside the app.
- Second-lunch rate for saved teams: target 1 in 3 within two weeks. Needs real login first.

## Hard invariants (tested, not tracked)

- No private constraint, name or allergy appears in a public link or the team-safe copy.
- A compromise or Instamart-only match is never shown as Covered.
- Cart preview never places an order. Checkout stays blocked.

## 60-second demo script

1. Open Moodish Enterprise as a manager. Save the team, or use the demo team.
2. Start lunch with a budget and **Team votes** or **Manager decides**.
3. Three teammates answer privately. One has a peanut allergy, one is Jain, one wants something spicy.
4. Close responses. The coverage board opens: `4 of 5 covered · 1 needs a swap`.
5. Select the plan and click **Approve this plan**. This moves the session to creator confirmation, which allows a swap. In **Team votes** mode, the team can vote first, then the manager approves a plan.
6. Apply one swap. The board updates to `5 of 5 covered`, with the small cost change shown.
7. Copy the plan summary into Slack. The channel sees the plan and totals, never allergies.
8. Confirm the cart preview. Nothing is ordered. Checkout stays blocked.

## Risks and answers

- **Swiggy WhatToEat is inside the ordering app.** We do not fight it solo. We win the team decision step and hand off to Swiggy.
- **Swiggy could add group coverage itself.** Our answer is the private preference flow, the rule receipt, and workplace channels. It is a moat of execution, not a guarantee.
- **Live Swiggy access is gated and can be limited later.** Keep fixture mode as a labelled demo. Do not build revenue or promises that depend on approved live access yet.
- **Group lunch is occasional.** Saved teams, repeat last lunch, and channel links lower the cost of the next lunch.
- **No real login in production yet.** Saved teams and second-lunch metrics wait for Google or Swiggy login.
- **Swaps can conflict with hard rules.** Only offer swaps that keep every hard rule green, freeze plan versions, and re-check rules on the server at confirm time.
- **Trust and privacy.** Show the rule receipt. Keep private constraints out of public views and team-safe copy. Delete saved team data on request.
