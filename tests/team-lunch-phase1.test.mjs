import test from "node:test";
import assert from "node:assert/strict";
import { createTools, createToolRuntime } from "../services/agent/src/tools.mjs";
import {
  applySwapToOption,
  participantItemCompatible,
  participantProductCompatible
} from "../services/agent/src/recommender.mjs";
import { validatePlanAssignmentsForSubmissions } from "../services/agent/src/group-service.mjs";
import { getGroupSession } from "../services/agent/src/memory.mjs";

async function demoTeamSession(tools, overrides = {}) {
  const session = await tools.create_group_meal_session({
    creatorId: "phase1-manager",
    headcount: 4,
    budgetPerPerson: 350,
    vibe: "team lunch",
    ...overrides
  });
  const people = [
    { participantId: "anaya", dietMode: "veg", mood: "cheesy and comforting" },
    { participantId: "kabir", dietMode: "non_veg", mood: "spicy chicken", dietaryRules: "high-protein" },
    { participantId: "meera", dietMode: "both", mood: "Chinese with a cold drink", allergies: "peanut" }
  ];
  for (const person of people) {
    await tools.submit_group_preferences({
      sessionId: session.sessionId,
      invitePasscode: session.invitePasscode,
      ...person
    });
  }
  return { session, people };
}

test("coverage board uses strict statuses and never counts Instamart-only or no-reply as covered", async () => {
  const tools = createTools();
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const top = ranked.recommendation.options[0];
  const coverage = top.coverage;
  const statuses = Object.fromEntries(coverage.participants.map((person) => [person.participantId, person.status]));

  assert.equal(coverage.coveredCount, 3);
  assert.equal(coverage.noReplyCount, 1);
  assert.equal(coverage.needsSwapCount, 0);
  assert.equal(coverage.instamartOnlyCount, 0);
  assert.equal(coverage.satisfiedCount, coverage.coveredCount);
  assert.equal(statuses.anaya, "covered");
  assert.equal(statuses.kabir, "covered");
  assert.equal(statuses.meera, "covered");
  assert.equal(statuses["Awaiting response 1"], "no_reply");
  assert.equal(coverage.headline, "3 of 4 covered · 1 no reply");
  assert.equal(coverage.participants.find((person) => person.status === "no_reply").statusLabel, "No reply yet");

  const fruitSession = await tools.create_group_meal_session({
    creatorId: "strict-fruit-manager",
    headcount: 2,
    budgetPerPerson: 400
  });
  await tools.submit_group_preferences({
    sessionId: fruitSession.sessionId,
    invitePasscode: fruitSession.invitePasscode,
    participantId: "fruit-person",
    dietMode: "veg",
    mood: "fruits"
  });
  await tools.submit_group_preferences({
    sessionId: fruitSession.sessionId,
    invitePasscode: fruitSession.invitePasscode,
    participantId: "chicken-person",
    dietMode: "non_veg",
    mood: "spicy chicken"
  });
  const fruitRanked = await tools.rank_group_meal({ sessionId: fruitSession.sessionId, actorId: "strict-fruit-manager" });
  const fruitTop = fruitRanked.recommendation.options[0];
  const fruitPerson = fruitTop.coverage.participants.find((person) => person.participantId === "fruit-person");
  assert.equal(fruitTop.coverage.coveredCount, 1);
  assert.equal(fruitTop.coverage.instamartOnlyCount, 1);
  assert.equal(fruitPerson.status, "instamart_only");
  assert.equal(fruitPerson.statusLabel, "Instamart only");
  assert.equal(fruitTop.coverage.headline, "1 of 2 covered · 1 Instamart only");
});

test("group rank returns two to three plans with real trade-offs and labels", async () => {
  const tools = createTools();
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const options = ranked.recommendation.options;
  const labels = options.map((option) => option.planLabel);

  assert.ok(options.length >= 2 && options.length <= 3, `expected 2-3 plans, got ${options.length}`);
  assert.equal(new Set(labels).size, labels.length);
  assert.equal(options[0].planLabel, "Best match");
  assert.ok(options.every((option) => option.strategy && option.planLabelDetail));
  assert.ok(options.every((option) => option.tradeoffs.length > 0));

  const bestMatch = options[0];
  const oneKitchen = options.find((option) => option.strategy === "one_kitchen");
  assert.ok(oneKitchen, "expected a one-kitchen plan");
  assert.equal(oneKitchen.splitOrder, false);
  assert.equal(oneKitchen.foodSources.length, 1);
  assert.ok(bestMatch.splitOrder, "expected best match to use a split when needed");
  assert.ok(bestMatch.coverage.coveredCount >= oneKitchen.coverage.coveredCount);

  const cheapestLabelled = options.find((option) => option.planLabel.startsWith("Cheapest"));
  if (cheapestLabelled) {
    const lowestTotal = Math.min(...options.map((option) => option.estimatedTotal));
    assert.equal(cheapestLabelled.estimatedTotal, lowestTotal);
  }
  const signatures = options.map((option) =>
    `${option.items.map((item) => `${item.restaurantId}:${item.itemId}:${item.quantity}`).sort().join("|")}#${(option.instamartItems || [])
      .map((item) => `${item.productId}:${item.quantity}`)
      .sort()
      .join("|")}`
  );
  assert.equal(new Set(signatures).size, signatures.length, "plans must be distinct");
});

test("swap suggestions are safe, concrete, and computed from menu data", async () => {
  const tools = createTools();
  const { session, people } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const oneKitchen = ranked.recommendation.options.find((option) => option.strategy === "one_kitchen");
  assert.ok(oneKitchen.swapSuggestions.length >= 1);
  const peopleById = new Map((ranked.submissions || []).map((person) => [person.participantId, person]));

  for (const suggestion of oneKitchen.swapSuggestions) {
    const participant = peopleById.get(suggestion.participantId);
    assert.ok(participant, `suggestion for unknown participant ${suggestion.participantId}`);
    assert.ok(participantItemCompatible(suggestion.to.item, participant), "swap must keep hard dietary rules");
    assert.ok(suggestion.to.item.price <= session.budgetPerPerson || suggestion.type === "raise_budget");
    assert.ok(suggestion.suggestionId && suggestion.message);
    assert.ok(suggestion.headlineAfter.includes("covered"));
    assert.ok(suggestion.coveredAfter >= oneKitchen.coverage.coveredCount);
    if (suggestion.coversParticipant) assert.equal(suggestion.coveredAfter, oneKitchen.coverage.coveredCount + 1);
  }
  assert.ok(
    oneKitchen.swapSuggestions.some((suggestion) => suggestion.coversParticipant),
    "expected at least one swap that covers a participant"
  );
});

test("raise-budget swap covers an over-budget craving and freezes a new plan version", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "prawn-manager",
    headcount: 2,
    budgetPerPerson: 400
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "prawn-person",
    dietMode: "non_veg",
    mood: "prawn"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "chicken-person",
    dietMode: "non_veg",
    mood: "spicy chicken"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "prawn-manager" });
  const top = ranked.recommendation.options[0];
  assert.equal(top.coverage.headline, "1 of 2 covered · 1 needs a swap");
  const suggestion = top.swapSuggestions.find(
    (item) => item.participantId === "prawn-person" && item.type === "raise_budget"
  );
  assert.ok(suggestion, "expected a raise-budget swap for the prawn request");
  assert.equal(suggestion.budgetIncreasePerPerson, 49);
  assert.equal(suggestion.newBudgetPerPerson, 449);
  assert.equal(suggestion.coveredAfter, 2);
  assert.match(suggestion.message, /Raise budget by ₹49 per person/);

  const applied = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "prawn-manager",
    optionId: top.optionId,
    suggestionId: suggestion.suggestionId
  });
  const updated = applied.recommendation.options.find((option) => option.optionId === applied.selectedOptionId);
  const prawnPerson = updated.coverage.participants.find((person) => person.participantId === "prawn-person");

  assert.match(updated.optionId, /_v2$/);
  assert.equal(updated.version, 2);
  assert.equal(updated.parentOptionId, top.optionId);
  assert.equal(updated.coverage.headline, "2 of 2 covered");
  assert.equal(prawnPerson.status, "covered");
  assert.equal(prawnPerson.matchedItem, "Prawn Ghee Roast Bowl");
  assert.equal(applied.budgetPerPerson, 449);
  assert.equal(applied.totalBudget, 898);
  assert.equal(applied.recommendation.supersededPlans.length, 1);
  assert.equal(applied.recommendation.supersededPlans[0].optionId, top.optionId);
  assert.equal(applied.recommendation.supersededPlans[0].coverage.headline, "1 of 2 covered · 1 needs a swap");

  await tools.select_group_option({ sessionId: session.sessionId, actorId: "prawn-manager", optionId: updated.optionId });
  const cart = await tools.confirm_group_cart({ sessionId: session.sessionId, actorId: "prawn-manager", optionId: updated.optionId, confirmed: true });
  assert.equal(cart.state, "cart_built");
  assert.equal(cart.cart.checkoutBlocked, true);
  assert.ok(
    cart.cart.foodCarts.some((foodCart) => foodCart.items.some((item) => item.name === "Prawn Ghee Roast Bowl"))
  );
});

test("swap apply is manager-only, blocked during voting, and re-checks hard rules", async () => {
  const tools = createTools();
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const oneKitchen = ranked.recommendation.options.find((option) => option.strategy === "one_kitchen");
  const suggestion = oneKitchen.swapSuggestions.find((item) => item.coversParticipant);

  await assert.rejects(
    () =>
      tools.apply_group_swap({
        sessionId: session.sessionId,
        actorId: "someone-else",
        optionId: oneKitchen.optionId,
        suggestionId: suggestion.suggestionId
      }),
    /Creator or co-manager/
  );
  await assert.rejects(
    () =>
      tools.apply_group_swap({
        sessionId: session.sessionId,
        actorId: "phase1-manager",
        optionId: oneKitchen.optionId,
        suggestionId: "swap:missing"
      }),
    /Unknown swap suggestion/
  );

  const applied = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: oneKitchen.optionId,
    suggestionId: suggestion.suggestionId
  });
  const updated = applied.recommendation.options.find((option) => option.optionId === applied.selectedOptionId);
  assert.ok(updated.coverage.coveredCount > oneKitchen.coverage.coveredCount);
  assert.ok(updated.swapSuggestions.every((item) => item.participantId !== suggestion.participantId));

  const voteTools = createTools();
  const voteSession = await voteTools.create_group_meal_session({
    creatorId: "vote-manager",
    headcount: 2,
    approvalMode: "team_vote"
  });
  await voteTools.submit_group_preferences({
    sessionId: voteSession.sessionId,
    invitePasscode: voteSession.invitePasscode,
    participantId: "v1",
    mood: "office lunch"
  });
  const voteRanked = await voteTools.rank_group_meal({ sessionId: voteSession.sessionId, actorId: "vote-manager" });
  const voteOption = voteRanked.recommendation.options[0];
  await assert.rejects(
    () =>
      voteTools.apply_group_swap({
        sessionId: voteSession.sessionId,
        actorId: "vote-manager",
        optionId: voteOption.optionId,
        suggestionId: "swap:any"
      }),
    /Cannot apply a swap while session is voting/
  );

  const tampered = {
    planAssignments: [
      {
        participantId: "veg-person",
        item: { itemId: "i9", name: "Hyderabadi Chicken Dum Biryani", tags: ["non-veg", "chicken"] }
      }
    ]
  };
  assert.throws(
    () => validatePlanAssignmentsForSubmissions(tampered, { "veg-person": { dietMode: "veg", dietaryRules: [], allergies: [] } }),
    /breaks a hard dietary rule/
  );
  assert.equal(
    validatePlanAssignmentsForSubmissions(
      { planAssignments: [{ participantId: "veg-person", item: { name: "Paneer Momos", tags: ["veg"] } }] },
      { "veg-person": { dietMode: "veg", dietaryRules: [], allergies: [] } }
    ),
    true
  );
});

test("plan summaries have a team-safe copy and a private manager copy", async () => {
  const tools = createTools();
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const top = ranked.recommendation.options[0];
  const summaries = ranked.planSummaries[top.optionId];

  assert.ok(summaries.teamSafe && summaries.manager);
  assert.match(summaries.teamSafe, /Coverage: 3 of 4 covered · 1 no reply/);
  assert.match(summaries.teamSafe, /Cart preview only\. Moodish never places an order without confirmation\./);
  for (const privateValue of ["anaya", "kabir", "meera", "Awaiting response", "peanut", "high-protein", "Rule receipt", "Allergy:"]) {
    assert.equal(
      summaries.teamSafe.toLowerCase().includes(privateValue.toLowerCase()),
      false,
      `team-safe summary leaked: ${privateValue}`
    );
  }
  assert.match(summaries.teamSafe, /1 has not replied/);

  assert.match(summaries.manager, /manager copy \(private\)/);
  for (const expected of ["anaya", "kabir", "meera", "peanut", "High protein", "Rule receipt", "Veg ✓", "Allergy: peanut ✓"]) {
    assert.ok(summaries.manager.includes(expected), `manager summary should include: ${expected}`);
  }

  const publicView = await tools.get_group_meal_session({ sessionId: session.sessionId });
  assert.equal("planSummaries" in publicView, false);
  assert.equal(JSON.stringify(publicView).includes("peanut"), false);
  assert.equal(JSON.stringify(publicView).includes("anaya"), false);
  assert.ok(publicView.options.every((option) => option.coverage && option.planLabel));
  assert.equal(publicView.options[0].coverage.headline, "3 of 4 covered · 1 no reply");
});

test("one-kitchen swap updates the plan label, trade-offs, and summaries to match the new plan", async () => {
  const tools = createTools();
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const oneKitchen = ranked.recommendation.options.find((option) => option.strategy === "one_kitchen");
  const suggestion = oneKitchen.swapSuggestions.find((item) => item.coversParticipant && item.type === "add_kitchen");
  assert.ok(suggestion, "expected an add-kitchen swap on the one-kitchen plan");
  assert.ok(oneKitchen.tradeoffs.includes("Single-kitchen plan may need more swaps"));

  const applied = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: oneKitchen.optionId,
    suggestionId: suggestion.suggestionId
  });
  const updated = applied.recommendation.options.find((option) => option.optionId === applied.selectedOptionId);

  assert.equal(updated.splitOrder, true);
  assert.equal(updated.foodSources.length, 2);
  assert.equal(updated.planLabel, "One kitchen + swap");
  assert.match(updated.planLabelDetail, /Updated with a swap · now split across 2 kitchens/);
  assert.equal(updated.tradeoffs.includes("Single-kitchen plan may need more swaps"), false);
  assert.ok(updated.tradeoffs.includes("Multiple Food fulfilments are required"));
  assert.ok(updated.coverage.coveredCount > oneKitchen.coverage.coveredCount);

  const summaries = applied.planSummaries[updated.optionId];
  assert.match(summaries.teamSafe, /Team lunch plan · One kitchen \+ swap/);
  assert.match(summaries.teamSafe, new RegExp(`Coverage: ${updated.coverage.headline.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(summaries.teamSafe, /Split across 2 kitchens/);
  assert.match(summaries.manager, /Swaps applied:\n- kabir: default serving → Tandoori Chicken Tikka \(add_kitchen, \+₹329\)/);
});

test("remaining swap suggestions refresh after a swap and a second swap can apply", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "prawn-team-manager",
    headcount: 2,
    budgetPerPerson: 400
  });
  for (const participantId of ["prawn-one", "prawn-two"]) {
    await tools.submit_group_preferences({
      sessionId: session.sessionId,
      invitePasscode: session.invitePasscode,
      participantId,
      dietMode: "non_veg",
      mood: "prawn"
    });
  }
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "prawn-team-manager" });
  const top = ranked.recommendation.options[0];
  const first = top.swapSuggestions.find((item) => item.participantId === "prawn-one" && item.type === "raise_budget");
  const secondBefore = top.swapSuggestions.find((item) => item.participantId === "prawn-two" && item.type === "raise_budget");
  assert.ok(first && secondBefore);

  const afterFirst = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "prawn-team-manager",
    optionId: top.optionId,
    suggestionId: first.suggestionId
  });
  const versionTwo = afterFirst.recommendation.options.find((option) => option.optionId === afterFirst.selectedOptionId);
  const secondAfter = versionTwo.swapSuggestions.find((item) => item.participantId === "prawn-two");

  assert.equal(versionTwo.planLabel, "Best match + swap");
  assert.match(versionTwo.planLabelDetail, /Updated with a swap · 1 of 2 covered · 1 needs a swap/);
  assert.equal(afterFirst.budgetPerPerson, 449);
  assert.ok(secondAfter, "expected the second participant's swap to remain");
  assert.equal(secondAfter.type, "swap_item");
  assert.equal(secondAfter.budgetIncreasePerPerson, 0);
  assert.equal(secondAfter.newBudgetPerPerson, 449);
  assert.match(secondAfter.message, /^Swap in Prawn Ghee Roast Bowl/);
  assert.equal(secondAfter.coveredAfter, 2);
  assert.equal(secondAfter.headlineAfter, "2 of 2 covered");
  assert.equal(secondAfter.withinBudgetAfter, true);
  assert.equal(versionTwo.swapSuggestions.some((item) => item.suggestionId === first.suggestionId), false);

  const afterSecond = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "prawn-team-manager",
    optionId: versionTwo.optionId,
    suggestionId: secondAfter.suggestionId
  });
  const versionThree = afterSecond.recommendation.options.find((option) => option.optionId === afterSecond.selectedOptionId);
  assert.match(versionThree.optionId, /_v3$/);
  assert.equal(versionThree.version, 3);
  assert.equal(versionThree.parentOptionId, versionTwo.optionId);
  assert.equal(versionThree.coverage.headline, "2 of 2 covered");
  assert.equal(versionThree.estimatedTotal, 898);
  assert.equal(versionThree.swapSuggestions.length, 0);
  assert.equal(afterSecond.recommendation.supersededPlans.length, 2);
  assert.equal(afterSecond.recommendation.supersededPlans[1].optionId, versionTwo.optionId);
});

test("safe-alternative swap applies honestly without claiming coverage", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "sushi-manager",
    headcount: 2,
    budgetPerPerson: 400
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "sushi-person",
    dietMode: "non_veg",
    mood: "sushi"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "chicken-person",
    dietMode: "non_veg",
    mood: "spicy chicken"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "sushi-manager" });
  const top = ranked.recommendation.options[0];
  assert.equal(top.coverage.headline, "1 of 2 covered · 1 needs a swap");
  const safe = top.swapSuggestions.find((item) => item.participantId === "sushi-person" && item.type === "safe_alternative");
  assert.ok(safe, "expected a safe-alternative swap when no dish matches the craving");
  assert.equal(safe.coversParticipant, false);
  assert.match(safe.message, /still needs a swap: no exact match nearby; safe alternative is/);
  assert.equal(safe.coveredAfter, 1);

  const applied = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "sushi-manager",
    optionId: top.optionId,
    suggestionId: safe.suggestionId
  });
  const updated = applied.recommendation.options.find((option) => option.optionId === applied.selectedOptionId);
  const person = updated.coverage.participants.find((item) => item.participantId === "sushi-person");

  assert.equal(updated.coverage.headline, "1 of 2 covered · 1 needs a swap");
  assert.equal(updated.coverage.coveredCount, top.coverage.coveredCount);
  assert.equal(person.status, "needs_swap");
  assert.equal(person.matchedItem, safe.to.name);
  assert.match(person.note, /still not an exact match/);
  assert.equal(updated.planLabel, "Best match + swap");
  assert.match(updated.planLabelDetail, /Updated with a swap · 1 of 2 covered · 1 needs a swap/);
  assert.equal(updated.swapSuggestions.some((item) => item.suggestionId === safe.suggestionId), false);
  const remaining = updated.swapSuggestions.find((item) => item.participantId === "sushi-person");
  if (remaining) {
    assert.equal(remaining.from.name, safe.to.name);
    assert.equal(remaining.priceDelta, remaining.to.price - safe.to.price);
    assert.equal(remaining.coveredAfter, 1);
  }
});

test("default servings stay within the per-person and total budget", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "default-manager",
    headcount: 2,
    budgetPerPerson: 300
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "salad-person",
    dietMode: "veg",
    mood: "thai salad"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "default-manager" });
  const oneKitchen = ranked.recommendation.options.find((option) => option.strategy === "one_kitchen");
  assert.ok(oneKitchen, "expected a one-kitchen plan");

  for (const option of ranked.recommendation.options) {
    assert.ok(option.estimatedTotal <= ranked.totalBudget, `${option.optionId} exceeds total budget`);
    for (const assignment of option.planAssignments) {
      if (assignment.item) assert.ok(assignment.item.price <= 300);
    }
    const noReply = option.planAssignments.find((assignment) => assignment.status === "no_reply");
    assert.ok(noReply, "expected a no-reply row");
    if (noReply.item) assert.ok(noReply.item.price <= 300);
  }
  const defaultServing = oneKitchen.planAssignments.find((assignment) => assignment.status === "no_reply");
  assert.ok(defaultServing.item, "expected an affordable default serving in the one-kitchen plan");
  assert.notEqual(defaultServing.item.name, "Basil Chicken Rice Box");
  assert.ok(oneKitchen.estimatedTotal <= ranked.totalBudget);
});

test("rules show not checked when no dish is assigned", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "unchecked-manager",
    headcount: 2,
    budgetPerPerson: 350
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "steak-person",
    dietMode: "non_veg",
    dietaryRules: "high-protein",
    allergies: "peanut",
    mood: "steak"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "chinese-person",
    dietMode: "veg",
    mood: "chinese"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "unchecked-manager" });
  const top = ranked.recommendation.options[0];
  const person = top.coverage.participants.find((item) => item.participantId === "steak-person");

  assert.equal(person.status, "no_safe_match");
  assert.equal(person.matchedItem, null);
  assert.equal(person.rules.length, 3);
  for (const rule of person.rules) {
    assert.equal(rule.pass, null);
    assert.match(rule.detail, /Not checked: no item assigned/);
  }
  const covered = top.coverage.participants.find((item) => item.participantId === "chinese-person");
  assert.equal(covered.status, "covered");
  assert.ok(covered.rules.every((rule) => rule.pass === true));
});

test("an accompaniment match never counts as a covered meal", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "mint-manager",
    headcount: 2,
    budgetPerPerson: 350
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "mint-person",
    dietMode: "both",
    mood: "mint"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "chicken-person",
    dietMode: "non_veg",
    mood: "spicy chicken"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "mint-manager" });

  for (const option of ranked.recommendation.options) {
    const person = option.coverage.participants.find((item) => item.participantId === "mint-person");
    if (person.status === "covered") {
      assert.notEqual(person.matchedItem, "Mint Chutney Cup");
    }
    assert.notEqual(person.matchedItem, "Mint Chutney Cup", "chutney must not be assigned as a meal");
  }
  const top = ranked.recommendation.options[0];
  const mintPerson = top.coverage.participants.find((item) => item.participantId === "mint-person");
  assert.equal(mintPerson.status, "instamart_only");
  assert.equal(mintPerson.matchedItem, "Mint Lemon Sparkler");
  assert.equal(top.coverage.headline.includes("2 of 2 covered"), false);
});

test("swap suggestions filter over-limit items and apply re-checks both budgets", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "budget-manager",
    headcount: 2,
    budgetPerPerson: 300
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "sushi-person",
    dietMode: "non_veg",
    mood: "sushi"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "chicken-person",
    dietMode: "non_veg",
    mood: "spicy chicken"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "budget-manager" });
  const top = ranked.recommendation.options[0];
  assert.ok(top.swapSuggestions.length >= 1);
  for (const suggestion of top.swapSuggestions) {
    assert.ok(suggestion.to.price <= 300, "suggestion must fit the per-person budget");
    assert.ok(suggestion.newEstimatedTotal <= ranked.totalBudget, "suggestion must fit the total budget");
  }

  const stored = await getGroupSession(session.sessionId);
  const overLimit = {
    suggestionId: "swap:injected-over-budget",
    participantId: "sushi-person",
    mood: "sushi",
    type: "safe_alternative",
    coversParticipant: false,
    from: null,
    to: {
      itemId: "i0b",
      name: "Tandoori Chicken Tikka",
      price: 329,
      restaurantId: "r0",
      restaurantName: "Delhi Chaap Junction",
      item: {
        itemId: "i0b",
        name: "Tandoori Chicken Tikka",
        price: 329,
        tags: ["non-veg", "chicken", "tandoori", "high-protein"]
      }
    },
    priceDelta: 329,
    newEstimatedTotal: 618,
    newBudgetPerPerson: 300,
    budgetIncreasePerPerson: 0,
    coveredAfter: 1,
    headlineAfter: "1 of 2 covered · 1 needs a swap",
    withinBudgetAfter: false,
    message: "Injected over-budget alternative"
  };
  stored.recommendation.options[0].swapSuggestions.push(overLimit);
  await assert.rejects(
    () =>
      tools.apply_group_swap({
        sessionId: session.sessionId,
        actorId: "budget-manager",
        optionId: top.optionId,
        suggestionId: overLimit.suggestionId
      }),
    /per-person budget/
  );

  assert.throws(
    () =>
      validatePlanAssignmentsForSubmissions(
        {
          estimatedTotal: 400,
          planAssignments: [
            { participantId: "veg-person", item: { name: "Paneer Momos", price: 199, tags: ["veg"] } }
          ]
        },
        { "veg-person": { dietMode: "veg", dietaryRules: [], allergies: [] } },
        { budgetPerPerson: 300, totalBudget: 300 }
      ),
    /group budget ceiling/
  );
  assert.throws(
    () =>
      validatePlanAssignmentsForSubmissions(
        {
          estimatedTotal: 329,
          planAssignments: [
            { participantId: "veg-person", item: { name: "Paneer Momos", price: 329, tags: ["veg"] } }
          ]
        },
        { "veg-person": { dietMode: "veg", dietaryRules: [], allergies: [] } },
        { budgetPerPerson: 300, totalBudget: 600 }
      ),
    /per-person budget/
  );
});

test("applying a stale budget raise never lowers the session ceiling", async () => {
  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "ceiling-manager",
    headcount: 2,
    budgetPerPerson: 1200
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "paneer-person",
    dietMode: "veg",
    mood: "paneer"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "prawn-person",
    dietMode: "non_veg",
    mood: "prawn"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "ceiling-manager" });
  assert.equal(ranked.recommendation.request.budgetPerPerson, 1200);
  const top = ranked.recommendation.options[0];
  const prawn = top.planAssignments.find((assignment) => assignment.participantId === "prawn-person");
  assert.ok(prawn && prawn.item);
  const staleRaise = {
    suggestionId: "swap:stale-raise",
    participantId: "prawn-person",
    mood: "prawn",
    type: "raise_budget",
    coversParticipant: true,
    from: { name: prawn.item.name, price: prawn.item.price },
    to: {
      itemId: "i-lobster",
      name: "Lobster Feast",
      price: 1100,
      restaurantId: "r15",
      restaurantName: "Coast & Curry",
      item: { itemId: "i-lobster", name: "Lobster Feast", price: 1100, tags: ["non-veg", "seafood"] }
    },
    priceDelta: 1100 - prawn.item.price,
    newBudgetPerPerson: 1100,
    budgetIncreasePerPerson: 800,
    message: "Old raise suggestion"
  };
  const rebuilt = applySwapToOption({
    option: top,
    suggestion: staleRaise,
    participants: ranked.submissions,
    headcount: 2,
    budgetPerPerson: 1200,
    totalBudget: 2400
  });

  assert.equal(rebuilt.budgetPerPerson, 1200);
  assert.equal(rebuilt.totalBudget, 2400);
  assert.equal(rebuilt.appliedSwaps[0].type, "swap_item");
  assert.equal(rebuilt.appliedSwaps[0].budgetIncreasePerPerson, 0);
  assert.ok(rebuilt.estimatedTotal <= 2400);
});

test("confirm requires the reviewed plan version after a co-manager swap", async () => {
  const tools = createTools();
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const oneKitchen = ranked.recommendation.options.find((option) => option.strategy === "one_kitchen");
  const selected = await tools.select_group_option({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: oneKitchen.optionId
  });
  const suggestion = oneKitchen.swapSuggestions.find((item) => item.coversParticipant);
  const swapped = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: oneKitchen.optionId,
    suggestionId: suggestion.suggestionId
  });
  assert.notEqual(swapped.selectedOptionId, selected.selectedOptionId);

  await assert.rejects(
    () =>
      tools.confirm_group_cart({
        sessionId: session.sessionId,
        actorId: "phase1-manager",
        optionId: selected.selectedOptionId,
        confirmed: true
      }),
    /Selected plan changed/
  );
  await assert.rejects(
    () =>
      tools.confirm_group_cart({
        sessionId: session.sessionId,
        actorId: "phase1-manager",
        confirmed: true
      }),
    /optionId is required/
  );
  const confirmed = await tools.confirm_group_cart({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: swapped.selectedOptionId,
    confirmed: true
  });
  assert.equal(confirmed.state, "cart_built");
  assert.equal(confirmed.cart.splitOrder, true);
});

test("swaps are blocked while cart confirmation runs and state restores on failure", async () => {
  const runtime = createToolRuntime();
  const originalBuild = runtime.swiggy.buildFoodCart.bind(runtime.swiggy);
  let release;
  let markStarted;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  runtime.swiggy.buildFoodCart = async (args) => {
    markStarted();
    await gate;
    return originalBuild(args);
  };
  const tools = createTools(runtime);
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const option = ranked.recommendation.options[0];
  await tools.select_group_option({ sessionId: session.sessionId, actorId: "phase1-manager", optionId: option.optionId });
  const confirmPromise = tools.confirm_group_cart({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: option.optionId,
    confirmed: true
  });
  await started;
  const mid = await tools.get_group_meal_session({ sessionId: session.sessionId, actorId: "phase1-manager" });
  assert.equal(mid.state, "confirming_cart");
  await assert.rejects(
    () =>
      tools.apply_group_swap({
        sessionId: session.sessionId,
        actorId: "phase1-manager",
        optionId: option.optionId,
        suggestionId: "swap:any"
      }),
    /Cannot apply a swap while session is confirming_cart/
  );
  release();
  const built = await confirmPromise;
  assert.equal(built.state, "cart_built");
  assert.ok(built.revision > mid.revision);

  const failingRuntime = createToolRuntime();
  failingRuntime.swiggy.buildFoodCart = async () => {
    throw new Error("gateway down");
  };
  const failingTools = createTools(failingRuntime);
  const failingSession = await demoTeamSession(failingTools, { creatorId: "phase1-manager" });
  const failingRanked = await failingTools.rank_group_meal({
    sessionId: failingSession.session.sessionId,
    actorId: "phase1-manager"
  });
  const failingOption = failingRanked.recommendation.options[0];
  await failingTools.select_group_option({
    sessionId: failingSession.session.sessionId,
    actorId: "phase1-manager",
    optionId: failingOption.optionId
  });
  let failure;
  try {
    await failingTools.confirm_group_cart({
      sessionId: failingSession.session.sessionId,
      actorId: "phase1-manager",
      optionId: failingOption.optionId,
      confirmed: true
    });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure);
  assert.equal(failure.retryable, true);
  assert.equal(failure.partialCart, false);
  const restored = await failingTools.get_group_meal_session({
    sessionId: failingSession.session.sessionId,
    actorId: "phase1-manager"
  });
  assert.equal(restored.state, "awaiting_creator_confirmation");
  assert.equal(restored.cart, null);
});

test("a failed audit does not hide a saved swap and retry returns the saved version", async () => {
  const runtime = createToolRuntime();
  runtime.logAudit = async () => {
    throw new Error("audit store offline");
  };
  const tools = createTools(runtime);
  const { session } = await demoTeamSession(tools);
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "phase1-manager" });
  const oneKitchen = ranked.recommendation.options.find((option) => option.strategy === "one_kitchen");
  const suggestion = oneKitchen.swapSuggestions.find((item) => item.coversParticipant);
  const applied = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: oneKitchen.optionId,
    suggestionId: suggestion.suggestionId
  });
  const updated = applied.recommendation.options.find((option) => option.optionId === applied.selectedOptionId);
  assert.equal(updated.parentOptionId, oneKitchen.optionId);
  assert.equal(updated.version, 2);

  const retry = await tools.apply_group_swap({
    sessionId: session.sessionId,
    actorId: "phase1-manager",
    optionId: oneKitchen.optionId,
    suggestionId: suggestion.suggestionId
  });
  assert.equal(retry.selectedOptionId, applied.selectedOptionId);
  assert.equal(retry.revision, applied.revision);
  assert.equal(retry.recommendation.supersededPlans.length, applied.recommendation.supersededPlans.length);
});

test("product dietary evidence is checked before matching and confirm", async () => {
  const vegan = { dietMode: "veg", dietaryRules: ["vegan"], allergies: [] };
  assert.equal(
    participantProductCompatible({ name: "Fruit Yogurt Cup", tags: ["fruit", "dairy", "veg"] }, vegan),
    false
  );
  assert.equal(
    participantProductCompatible({ name: "Seasonal Fruit Box", tags: ["fruit", "veg", "vegan"] }, vegan),
    true
  );
  assert.throws(
    () =>
      validatePlanAssignmentsForSubmissions(
        {
          estimatedTotal: 149,
          planAssignments: [
            {
              participantId: "vegan-person",
              product: { name: "Fruit Yogurt Cup", price: 129, tags: ["fruit", "dairy", "veg"] }
            }
          ]
        },
        { "vegan-person": { dietMode: "veg", dietaryRules: ["vegan"], allergies: [] } },
        { budgetPerPerson: 400, totalBudget: 800 }
      ),
    /hard dietary or allergy rule/
  );

  const tools = createTools();
  const session = await tools.create_group_meal_session({
    creatorId: "vegan-manager",
    headcount: 2,
    budgetPerPerson: 400
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "vegan-fruit",
    dietMode: "veg",
    dietaryRules: "vegan",
    mood: "fruits"
  });
  await tools.submit_group_preferences({
    sessionId: session.sessionId,
    invitePasscode: session.invitePasscode,
    participantId: "chicken-person",
    dietMode: "non_veg",
    mood: "spicy chicken"
  });
  const ranked = await tools.rank_group_meal({ sessionId: session.sessionId, actorId: "vegan-manager" });
  const top = ranked.recommendation.options[0];
  const fruit = top.coverage.participants.find((item) => item.participantId === "vegan-fruit");
  assert.equal(fruit.status, "instamart_only");
  assert.equal(fruit.matchedItem, "Seasonal Fruit Box");
  const veganRule = fruit.rules.find((rule) => rule.rule === "vegan");
  assert.ok(veganRule);
  assert.equal(veganRule.pass, true);
  assert.match(veganRule.detail, /carries the vegan tag/);

  await tools.select_group_option({ sessionId: session.sessionId, actorId: "vegan-manager", optionId: top.optionId });
  const confirmed = await tools.confirm_group_cart({
    sessionId: session.sessionId,
    actorId: "vegan-manager",
    optionId: top.optionId,
    confirmed: true
  });
  assert.equal(confirmed.state, "cart_built");
  assert.ok(confirmed.cart.instamartCartPreview.items.some((item) => item.name === "Seasonal Fruit Box"));
});
