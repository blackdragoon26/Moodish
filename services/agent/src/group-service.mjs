import crypto from "node:crypto";
import { makeRecommendationId, normalizeList, nowIso } from "./contracts.mjs";
import { getGroupSession, logAudit, recordMealHistory, saveGroupSession } from "./memory.mjs";
import {
  applySwapToOption,
  buildConfirmedCart,
  participantItemCompatible,
  participantProductCompatible,
  planOfficeLunch
} from "./recommender.mjs";

const STATES = new Set([
  "collecting",
  "locked",
  "ranking",
  "voting",
  "awaiting_manager",
  "awaiting_creator_confirmation",
  "confirming_cart",
  "cart_built",
  "expired",
  "cancelled"
]);
const PLATFORMS = new Set(["web", "slack", "teams", "discord"]);
const APPROVAL_MODES = new Set(["manager_decides", "team_vote", "automatic"]);

export async function createGroupSession(args = {}) {
  const now = nowIso();
  const creatorId = required(args.creatorId, "creatorId");
  const invitePasscode = createInvitePasscode();
  const invitePasscodeSalt = crypto.randomBytes(16).toString("hex");
  const session = {
    sessionId: makeRecommendationId("group"),
    platform: PLATFORMS.has(args.platform) ? args.platform : "web",
    workspaceId: String(args.workspaceId || "web"),
    channelId: String(args.channelId || "private"),
    creatorId,
    invitePasscodeHash: hashInvitePasscode(invitePasscode, invitePasscodeSalt),
    invitePasscodeSalt,
    coManagerIds: unique(args.coManagerIds),
    headcount: bounded(args.headcount, 2, 500, 6),
    responseDeadline: args.responseDeadline || new Date(Date.now() + 30 * 60_000).toISOString(),
    budgetPerPerson: bounded(args.budgetPerPerson, 120, 2000, 350),
    totalBudget: null,
    desiredDeliveryTime: args.desiredDeliveryTime || null,
    vibe: String(args.vibe || "team meal"),
    servingStyle: args.servingStyle === "shared" ? "shared" : "individual",
    approvalMode: APPROVAL_MODES.has(args.approvalMode) ? args.approvalMode : "manager_decides",
    state: "collecting",
    submissions: {},
    votes: {},
    recommendation: null,
    selectedOptionId: null,
    cart: null,
    createdAt: now,
    updatedAt: now,
    revision: 0
  };
  session.totalBudget = session.headcount * session.budgetPerPerson;
  await commitGroupSession(session);
  await logAudit("group_session_created", {
    sessionId: session.sessionId,
    platform: session.platform,
    workspaceId: session.workspaceId
  });
  return { ...privateSessionView(session), invitePasscode };
}

export async function submitGroupPreference(args = {}) {
  const session = await requireSession(args.sessionId);
  requireInvitePasscode(session, args.invitePasscode, args.bypassInvitePasscode);
  assertState(session, "collecting");
  expireIfNeeded(session);
  assertState(session, "collecting");
  const participantId = required(args.participantId, "participantId");
  session.submissions[participantId] = {
    participantId,
    dietMode: normalizeDietMode(args.dietMode),
    dietaryRules: cleanRules(args.dietaryRules),
    allergies: cleanRules(args.allergies),
    mood: String(args.mood || "").trim(),
    discoveryMode: ["comfort", "balanced", "explore"].includes(args.discoveryMode)
      ? args.discoveryMode
      : "balanced",
    submittedAt: nowIso()
  };
  await commitGroupSession(session);
  await logAudit("group_preference_submitted", { sessionId: session.sessionId, participantIdHash: safeActor(participantId) });
  return publicSessionView(session);
}

export async function lockAndRankGroupSession(args = {}, runtime) {
  const session = await requireSession(args.sessionId);
  requireManager(session, args.actorId);
  assertState(session, "collecting");
  expireIfNeeded(session);
  assertState(session, "collecting");
  session.state = "locked";
  await commitGroupSession(session);

  session.state = "ranking";
  await commitGroupSession(session);
  const aggregate = aggregatePreferences(session);
  const recommendation = await planOfficeLunch({
    request: {
      headcount: Math.max(Object.keys(session.submissions).length, session.headcount),
      budgetPerPerson: session.budgetPerPerson,
      query: aggregate.moods.join(" ") || "team lunch",
      participantPreferences: Object.values(session.submissions),
      dietMode: aggregate.dietMode,
      dietaryRules: aggregate.sharedRules,
      allergies: aggregate.allergies,
      vegCount: aggregate.vegCount,
      nonVegCount: aggregate.nonVegCount,
      bothCount: aggregate.bothCount,
      includeInstamartAddOns: true
    },
    teamProfile: {
      headcount: session.headcount,
      budgetPerPerson: session.budgetPerPerson,
      dietaryRules: [],
      cuisineAvoidList: []
    },
    swiggy: runtime.swiggy,
    ai: runtime.ai
  });
  session.recommendation = recommendation;
  if (session.approvalMode === "automatic") {
    session.selectedOptionId = recommendation.options[0]?.optionId || null;
    session.state = "awaiting_creator_confirmation";
  } else if (session.approvalMode === "team_vote") {
    session.state = "voting";
  } else {
    session.state = "awaiting_manager";
  }
  await commitGroupSession(session);
  await logAudit("group_session_ranked", { sessionId: session.sessionId, approvalMode: session.approvalMode });
  return privateSessionView(session);
}

export async function voteGroupOption(args = {}) {
  const session = await requireSession(args.sessionId);
  requireInvitePasscode(session, args.invitePasscode, args.bypassInvitePasscode);
  assertState(session, "voting");
  const participantId = required(args.participantId, "participantId");
  const optionId = validOption(session, args.optionId);
  session.votes[participantId] = { optionId, votedAt: nowIso() };
  await commitGroupSession(session);
  return publicSessionView(session);
}

export async function selectGroupOption(args = {}) {
  const session = await requireSession(args.sessionId);
  requireManager(session, args.actorId);
  if (!["awaiting_manager", "voting"].includes(session.state)) {
    throw stateError(`Cannot select an option while session is ${session.state}`);
  }
  session.selectedOptionId =
    args.optionId || (session.state === "voting" ? winningVoteOption(session) : session.recommendation?.options[0]?.optionId);
  validOption(session, session.selectedOptionId);
  session.state = "awaiting_creator_confirmation";
  await commitGroupSession(session);
  await logAudit("group_option_selected", { sessionId: session.sessionId, optionId: session.selectedOptionId });
  return privateSessionView(session);
}

export async function confirmGroupCart(args = {}, runtime) {
  const session = await requireSession(args.sessionId);
  if (String(args.actorId) !== session.creatorId) {
    const error = new Error("Only the session creator can confirm the Swiggy cart");
    error.status = 403;
    throw error;
  }
  assertState(session, "awaiting_creator_confirmation");
  if (args.confirmed !== true) throw stateError("Explicit creator confirmation is required");
  if (!args.optionId) {
    const error = new Error("optionId is required to confirm the reviewed plan");
    error.status = 400;
    throw error;
  }
  if (String(args.optionId) !== String(session.selectedOptionId)) {
    const error = new Error("Selected plan changed. Review the new plan before confirming.");
    error.status = 409;
    throw error;
  }
  const selectedOption = session.recommendation.options.find((option) => option.optionId === args.optionId);
  if (!selectedOption) {
    const error = new Error("Unknown group recommendation option");
    error.status = 404;
    throw error;
  }
  validatePlanAssignmentsForSubmissions(selectedOption, session.submissions, {
    budgetPerPerson: session.budgetPerPerson,
    totalBudget: session.totalBudget
  });
  session.state = "confirming_cart";
  await commitGroupSession(session);
  let cart = null;
  try {
    cart = await buildConfirmedCart({
      recommendation: session.recommendation,
      optionId: selectedOption.optionId,
      addOnProductIds: args.addOnProductIds || [],
      swiggy: runtime.swiggy,
      confirmed: true
    });
    const selectedAddOnIds = new Set(normalizeList(args.addOnProductIds));
    const selectedGroupAddOns = (selectedOption.groupAddOns || []).filter((item) =>
      selectedAddOnIds.has(item.productId)
    );
    const mealMemoryEntry = await recordMealHistory({
      userIdHash: session.creatorId,
      recommendationId: session.recommendation.recommendationId,
      restaurantName:
        selectedOption.foodSources?.map((source) => source.restaurantName).join(" + ") ||
        selectedOption.restaurantName,
      cuisine: selectedOption.cuisine,
      items: selectedOption.items?.map((item) => ({
        name: item.name,
        quantity: item.quantity,
        restaurantName: item.restaurantName
      })) || [],
      addOns: [
        ...(selectedOption.instamartItems || []),
        ...selectedGroupAddOns
      ].map((item) => ({ name: item.name, price: item.price, quantity: item.quantity || 1 })),
      foodTotal: cart.foodCart.total,
      instamartTotal: cart.instamartCartPreview.total,
      dataSource: session.recommendation.transparency?.dataSource || "fixture",
      groupSessionId: session.sessionId,
      headcount: session.headcount
    });
    session.cart = cart;
    session.mealMemoryEntry = mealMemoryEntry;
    session.state = "cart_built";
    await commitGroupSession(session);
  } catch (error) {
    session.state = "awaiting_creator_confirmation";
    await commitGroupSession(session);
    error.retryable = true;
    error.partialCart = Boolean(cart);
    throw error;
  }
  await safeLogAudit(runtime, "group_cart_built", { sessionId: session.sessionId });
  return privateSessionView(session);
}

export async function applyGroupSwap(args = {}, runtime = {}) {
  const session = await requireSession(args.sessionId);
  requireManager(session, args.actorId);
  if (!["awaiting_manager", "awaiting_creator_confirmation"].includes(session.state)) {
    throw stateError(`Cannot apply a swap while session is ${session.state}`);
  }
  const options = session.recommendation?.options || [];
  const optionId = args.optionId || session.selectedOptionId || options[0]?.optionId;
  const option = options.find((candidate) => candidate.optionId === optionId);
  if (!option) {
    const alreadyApplied = args.suggestionId
      ? options.find((candidate) =>
          (candidate.appliedSwaps || []).some((swap) => swap.suggestionId === args.suggestionId)
        )
      : null;
    if (alreadyApplied) return privateSessionView(session);
    const error = new Error("Unknown group recommendation option");
    error.status = 404;
    throw error;
  }
  if (!args.suggestionId) {
    const error = new Error("suggestionId is required");
    error.status = 400;
    throw error;
  }
  const suggestion = (option.swapSuggestions || []).find((item) => item.suggestionId === args.suggestionId);
  if (!suggestion) {
    const error = new Error("Unknown swap suggestion for this plan");
    error.status = 404;
    throw error;
  }
  const submission = session.submissions[suggestion.participantId];
  if (!submission) {
    const error = new Error("This participant preference is no longer in the session");
    error.status = 409;
    throw error;
  }
  if (!participantItemCompatible(suggestion.to.item, submission)) {
    const error = new Error("This swap breaks a hard dietary rule");
    error.status = 409;
    throw error;
  }
  const targetPrice = Number(suggestion.to?.item?.price ?? suggestion.to?.price ?? 0);
  const allowedPerPerson =
    suggestion.type === "raise_budget"
      ? Math.max(Number(session.budgetPerPerson), targetPrice)
      : Number(session.budgetPerPerson);
  if (suggestion.type !== "raise_budget" && targetPrice > Number(session.budgetPerPerson)) {
    const error = new Error("This swap exceeds the per-person budget");
    error.status = 409;
    throw error;
  }
  if (allowedPerPerson > 2000) {
    const error = new Error("This swap raises the budget above the allowed ceiling");
    error.status = 409;
    throw error;
  }
  const currentBudgetPerPerson = session.budgetPerPerson;
  const currentTotalBudget = session.totalBudget;
  const rebuilt = applySwapToOption({
    option,
    suggestion,
    participants: Object.values(session.submissions),
    headcount: session.headcount,
    budgetPerPerson: currentBudgetPerPerson,
    totalBudget: currentTotalBudget
  });
  const otherOptions = options.filter((candidate) => candidate.optionId !== option.optionId);
  const lowestOtherTotal = otherOptions.length
    ? Math.min(...otherOptions.map((candidate) => Number(candidate.estimatedTotal || 0)))
    : Infinity;
  if (rebuilt.planLabel?.startsWith("Cheapest") && rebuilt.estimatedTotal > lowestOtherTotal) {
    rebuilt.planLabel = rebuilt.strategy === "one_kitchen" ? "One kitchen + swap" : "Updated plan";
    rebuilt.planLabelDetail = `Was cheapest · now ₹${rebuilt.estimatedTotal} total`;
  }
  const nextBudgetPerPerson = Math.max(Number(currentBudgetPerPerson), Number(rebuilt.budgetPerPerson || 0));
  const nextTotalBudget = Math.max(Number(currentTotalBudget), Number(rebuilt.totalBudget || 0));
  if (nextBudgetPerPerson !== Number(currentBudgetPerPerson) || nextTotalBudget !== Number(currentTotalBudget)) {
    session.budgetPerPerson = nextBudgetPerPerson;
    session.totalBudget = nextTotalBudget;
    if (session.recommendation.request) {
      session.recommendation.request.budgetPerPerson = nextBudgetPerPerson;
      session.recommendation.request.totalBudget = nextTotalBudget;
    }
  }
  session.recommendation.options = options.map((candidate) =>
    candidate.optionId === option.optionId ? rebuilt : candidate
  );
  session.recommendation.supersededPlans = [
    ...(session.recommendation.supersededPlans || []),
    option
  ].slice(-10);
  session.selectedOptionId = rebuilt.optionId;
  await commitGroupSession(session);
  await safeLogAudit(runtime, "group_swap_applied", {
    sessionId: session.sessionId,
    optionId: rebuilt.optionId,
    participantIdHash: safeActor(suggestion.participantId)
  });
  return privateSessionView(session);
}

export function validatePlanAssignmentsForSubmissions(option, submissions = {}, budget = {}) {
  const hasPerPersonLimit = budget.budgetPerPerson !== undefined && Number.isFinite(Number(budget.budgetPerPerson));
  const hasTotalLimit = budget.totalBudget !== undefined && Number.isFinite(Number(budget.totalBudget));
  for (const assignment of option?.planAssignments || []) {
    const submission = submissions[assignment.participantId];
    if (assignment.item && submission && !participantItemCompatible(assignment.item, submission)) {
      const error = new Error(`Selected plan breaks a hard dietary rule for ${assignment.participantId}`);
      error.status = 409;
      throw error;
    }
    if (assignment.product && submission && !participantProductCompatible(assignment.product, submission)) {
      const error = new Error(`Selected plan breaks a hard dietary or allergy rule for ${assignment.participantId}`);
      error.status = 409;
      throw error;
    }
    if (hasPerPersonLimit) {
      const price = assignment.item
        ? Number(assignment.item.price || 0)
        : assignment.product
          ? Number(assignment.product.price || 0)
          : 0;
      if (price > Number(budget.budgetPerPerson)) {
        const error = new Error(`Selected plan exceeds the per-person budget for ${assignment.participantId}`);
        error.status = 409;
        throw error;
      }
    }
  }
  if (hasTotalLimit && Number(option?.estimatedTotal || 0) > Number(budget.totalBudget)) {
    const error = new Error("Selected plan exceeds the group budget ceiling");
    error.status = 409;
    throw error;
  }
  return true;
}

export async function getGroupSessionView(args = {}) {
  const session = await requireSession(args.sessionId);
  expireIfNeeded(session);
  await saveGroupSession(session);
  if (isManager(session, args.actorId)) return privateSessionView(session);
  return publicSessionView(session);
}

export async function verifyGroupInviteAccess(args = {}) {
  const session = await requireSession(args.sessionId);
  requireInvitePasscode(session, args.invitePasscode, false);
  return publicSessionView(session);
}

export async function cancelGroupSession(args = {}) {
  const session = await requireSession(args.sessionId);
  requireManager(session, args.actorId);
  if (["cart_built", "cancelled", "expired", "confirming_cart"].includes(session.state)) {
    throw stateError(`Cannot cancel ${session.state} session`);
  }
  session.state = "cancelled";
  await commitGroupSession(session);
  return privateSessionView(session);
}

export function publicSessionView(session) {
  const aggregate = aggregatePreferences(session);
  return {
    sessionId: session.sessionId,
    platform: session.platform,
    workspaceId: session.workspaceId,
    channelId: session.channelId,
    state: session.state,
    headcount: session.headcount,
    responseCount: Object.keys(session.submissions).length,
    responseDeadline: session.responseDeadline,
    budgetPerPerson: session.budgetPerPerson,
    totalBudget: session.totalBudget,
    vibe: session.vibe,
    servingStyle: session.servingStyle,
    approvalMode: session.approvalMode,
    invitePasscodeRequired: true,
    aggregate: {
      vegCount: aggregate.vegCount,
      nonVegCount: aggregate.nonVegCount,
      bothCount: aggregate.bothCount,
      restrictionCounts: aggregate.restrictionCounts,
      allergySubmissionCount: aggregate.allergySubmissionCount
    },
    // Each option is already a full coverage plan that tries to satisfy every
    // submitted request (splitting across restaurants and Instamart as
    // needed, per recommender.mjs's buildParticipantCoveragePlan) - there is
    // only ever one option to pick, not several to combine. coverageSummary/
    // splitOrder/foodSources let clients disclose that instead of implying a
    // single-restaurant choice.
    options: session.recommendation?.options?.map((option) => ({
      optionId: option.optionId,
      restaurantName: option.restaurantName,
      cuisine: option.cuisine,
      estimatedTotal: option.estimatedTotal,
      items: option.items.map((item) => ({ name: item.name, quantity: item.quantity })),
      splitOrder: option.splitOrder || false,
      foodSources: option.foodSources,
      planLabel: option.planLabel,
      planLabelDetail: option.planLabelDetail,
      strategy: option.strategy,
      tradeoffs: option.tradeoffs,
      // Same key ("coverage") as the full recommendation.options object
      // (available to the manager/creator via privateSessionView) so
      // clients can decode one shape regardless of which view they got -
      // this trimmed version just omits the per-participant `participants`
      // breakdown for non-manager viewers.
      coverage: option.coverage
        ? {
            totalParticipants: option.coverage.totalParticipants,
            coveredCount: option.coverage.coveredCount,
            instamartOnlyCount: option.coverage.instamartOnlyCount,
            needsSwapCount: option.coverage.needsSwapCount,
            noSafeMatchCount: option.coverage.noSafeMatchCount,
            noReplyCount: option.coverage.noReplyCount,
            satisfiedCount: option.coverage.satisfiedCount,
            compromiseCount: option.coverage.compromiseCount,
            headline: option.coverage.headline
          }
        : undefined
    })),
    voteCounts: voteCounts(session),
    selectedOptionId: session.selectedOptionId,
    updatedAt: session.updatedAt,
    revision: session.revision || 0
  };
}

function privateSessionView(session) {
  return {
    ...publicSessionView(session),
    creatorId: session.creatorId,
    coManagerIds: session.coManagerIds,
    submissions: Object.values(session.submissions),
    recommendation: session.recommendation,
    planSummaries: buildPlanSummariesForSession(session),
    cart: session.cart,
    mealMemoryEntry: session.mealMemoryEntry
  };
}

function buildPlanSummariesForSession(session) {
  const options = session.recommendation?.options || [];
  return Object.fromEntries(
    options.map((option) => [option.optionId, buildPlanSummaries(session, option)])
  );
}

function buildPlanSummaries(session, option) {
  return {
    teamSafe: buildTeamSafeSummary(session, option),
    manager: buildManagerSummary(session, option)
  };
}

function buildTeamSafeSummary(session, option) {
  const coverage = option?.coverage;
  if (!coverage) return "";
  const lines = [];
  lines.push(`Team lunch plan · ${option.planLabel || "Plan"}${option.planLabelDetail ? ` (${option.planLabelDetail})` : ""}`);
  lines.push(`Coverage: ${coverage.headline || `${coverage.coveredCount} of ${coverage.totalParticipants} covered`}`);
  const sources = (option.foodSources || []).map((source) => source.restaurantName);
  const fulfilment = sources.length > 1
    ? `Split across ${sources.length} kitchens (${sources.join(", ")})`
    : sources[0]
      ? `One kitchen (${sources[0]})`
      : "No food items";
  lines.push(
    `Plan: ${fulfilment} · ₹${option.estimatedTotal} total · budget ₹${session.totalBudget} (${coverage.withinBudget ? "within" : "over"} budget)`
  );
  const food = (option.items || []).map((item) => `${item.quantity}× ${item.name}`).join(" + ");
  lines.push(`Food: ${food || "None"}`);
  if ((option.instamartItems || []).length) {
    lines.push(
      `Instamart (separate fulfilment): ${option.instamartItems.map((item) => `${item.quantity}× ${item.name}`).join(" + ")}`
    );
  }
  const openItems = [];
  const swapCount = (coverage.needsSwapCount || 0) + (coverage.noSafeMatchCount || 0);
  if (swapCount) openItems.push(`${swapCount} ${swapCount === 1 ? "still needs" : "still need"} a safe swap`);
  if (coverage.instamartOnlyCount) openItems.push(`${coverage.instamartOnlyCount} ${coverage.instamartOnlyCount === 1 ? "is" : "are"} only matched with an Instamart item`);
  if (coverage.noReplyCount) openItems.push(`${coverage.noReplyCount} ${coverage.noReplyCount === 1 ? "has" : "have"} not replied`);
  if (openItems.length) lines.push(`Open items: ${openItems.join(" · ")}. Private details stay with the manager.`);
  lines.push("Cart preview only. Moodish never places an order without confirmation.");
  return lines.join("\n");
}

function buildManagerSummary(session, option) {
  const coverage = option?.coverage;
  if (!coverage) return "";
  const lines = [];
  lines.push(`Team lunch plan · manager copy (private) · ${option.planLabel || "Plan"}`);
  lines.push(`Coverage: ${coverage.headline || `${coverage.coveredCount} of ${coverage.totalParticipants} covered`}`);
  lines.push(
    `Budget: ₹${session.budgetPerPerson} per person · ₹${session.totalBudget} total ceiling · planned ₹${option.estimatedTotal} (${coverage.withinBudget ? "within" : "over"} budget)`
  );
  const sources = (option.foodSources || []).map((source) => source.restaurantName);
  lines.push(`Food kitchens: ${sources.join(", ") || "None"}`);
  const food = (option.items || []).map((item) => `${item.quantity}× ${item.name}`).join(" + ");
  lines.push(`Food: ${food || "None"}`);
  if ((option.instamartItems || []).length) {
    lines.push(
      `Instamart (separate fulfilment): ${option.instamartItems.map((item) => `${item.quantity}× ${item.name}`).join(" + ")}`
    );
  }
  lines.push("Per person:");
  for (const person of coverage.participants || []) {
    const where =
      person.source === "instamart"
        ? " [Instamart]"
        : person.restaurantName
          ? ` (${person.restaurantName})`
          : "";
    lines.push(
      `- ${person.participantId} — asked for “${person.request}” — ${person.statusLabel || person.status}: ${person.matchedItem || "no dish"}${where}`
    );
    if (person.rules?.length) {
      const checks = person.rules
        .map((rule) => `${rule.label} ${rule.pass === true ? "✓" : rule.pass === false ? "✗" : "—"} (${rule.detail})`)
        .join("; ");
      lines.push(`  Rule receipt: ${checks}`);
    } else {
      lines.push("  Rule receipt: no hard rules listed");
    }
  }
  if ((option.appliedSwaps || []).length) {
    lines.push("Swaps applied:");
    for (const swap of option.appliedSwaps) {
      const fromName = swap.from?.name || "default serving";
      const delta = Number(swap.priceDelta || 0);
      const deltaText = delta ? `, ${delta > 0 ? "+" : ""}₹${delta}` : "";
      lines.push(`- ${swap.participantId}: ${fromName} → ${swap.to?.name} (${swap.type}${deltaText})`);
    }
  }
  if ((option.swapSuggestions || []).length) {
    lines.push("Suggested swaps:");
    for (const suggestion of option.swapSuggestions.slice(0, 4)) {
      lines.push(`- ${suggestion.message}`);
    }
  }
  lines.push("Cart preview only. Moodish never places an order without confirmation.");
  return lines.join("\n");
}

function aggregatePreferences(session) {
  const submissions = Object.values(session.submissions);
  const vegCount = submissions.filter((item) => item.dietMode === "veg").length;
  const nonVegCount = submissions.filter((item) => item.dietMode === "non_veg").length;
  const bothCount = submissions.filter((item) => item.dietMode === "both").length;
  const restrictions = submissions.flatMap((item) => item.dietaryRules);
  const restrictionCounts = Object.fromEntries([...new Set(restrictions)].map((rule) => [rule, restrictions.filter((x) => x === rule).length]));
  return {
    vegCount,
    nonVegCount,
    bothCount,
    dietMode: vegCount > 0 && nonVegCount === 0 ? "veg" : "both",
    sharedRules: [...new Set(restrictions.filter((rule) => restrictions.filter((item) => item === rule).length === submissions.length))],
    allergies: [...new Set(submissions.flatMap((item) => item.allergies))],
    allergySubmissionCount: submissions.filter((item) => item.allergies.length).length,
    restrictionCounts,
    moods: submissions.map((item) => item.mood).filter(Boolean)
  };
}

function winningVoteOption(session) {
  const counts = voteCounts(session);
  return [...(session.recommendation?.options || [])]
    .sort((a, b) => (counts[b.optionId] || 0) - (counts[a.optionId] || 0) || b.score - a.score)[0]?.optionId;
}

function voteCounts(session) {
  const counts = {};
  for (const vote of Object.values(session.votes)) counts[vote.optionId] = (counts[vote.optionId] || 0) + 1;
  return counts;
}

function validOption(session, optionId) {
  if (!session.recommendation?.options?.some((option) => option.optionId === optionId)) {
    const error = new Error("Unknown group recommendation option");
    error.status = 404;
    throw error;
  }
  return optionId;
}

async function commitGroupSession(session) {
  session.revision = Number(session.revision || 0) + 1;
  session.updatedAt = nowIso();
  await saveGroupSession(session);
  return session;
}

async function safeLogAudit(runtime, event, details) {
  const audit = typeof runtime?.logAudit === "function" ? runtime.logAudit : logAudit;
  try {
    await audit(event, details);
    return true;
  } catch (error) {
    console.warn(`Audit log failed for ${event}: ${error.message}`);
    return false;
  }
}

async function requireSession(sessionId) {
  const session = await getGroupSession(required(sessionId, "sessionId"));
  if (!session) {
    const error = new Error("Unknown group session");
    error.status = 404;
    throw error;
  }
  return session;
}

function requireManager(session, actorId) {
  if (!isManager(session, actorId)) {
    const error = new Error("Creator or co-manager access is required");
    error.status = 403;
    throw error;
  }
}

function isManager(session, actorId) {
  return String(actorId || "") === session.creatorId || session.coManagerIds.includes(String(actorId || ""));
}

function assertState(session, expected) {
  if (session.state !== expected) throw stateError(`Expected ${expected} session, received ${session.state}`);
}

function expireIfNeeded(session) {
  if (session.state === "collecting" && Date.parse(session.responseDeadline) <= Date.now()) {
    session.state = "expired";
    session.updatedAt = nowIso();
  }
}

function stateError(message) {
  const error = new Error(message);
  error.status = 409;
  return error;
}

function required(value, name) {
  if (value === undefined || value === null || String(value).trim() === "") {
    const error = new Error(`${name} is required`);
    error.status = 400;
    throw error;
  }
  return String(value);
}

function bounded(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}

function unique(values) {
  return [...new Set(normalizeList(values))];
}

function cleanRules(values) {
  return unique(values)
    .map((value) => value.toLowerCase())
    .filter((value) => value !== "none");
}

function normalizeDietMode(value) {
  if (value === "veg" || value === "non_veg") return value;
  return "both";
}

function safeActor(value) {
  return `participant:${String(value).length}`;
}

function createInvitePasscode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(crypto.randomBytes(8), (byte) => alphabet[byte % alphabet.length]).join("");
}

function hashInvitePasscode(passcode, salt) {
  return crypto.scryptSync(String(passcode).trim().toUpperCase(), salt, 32).toString("hex");
}

function requireInvitePasscode(session, passcode, bypass) {
  if (bypass === true) return;
  const supplied = String(passcode || "").trim().toUpperCase();
  if (!supplied) {
    const error = new Error("Team passcode is required");
    error.status = 401;
    throw error;
  }
  const expected = Buffer.from(session.invitePasscodeHash || "", "hex");
  const actual = Buffer.from(hashInvitePasscode(supplied, session.invitePasscodeSalt), "hex");
  if (!expected.length || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    const error = new Error("Incorrect team passcode");
    error.status = 403;
    throw error;
  }
}

export { STATES as GROUP_SESSION_STATES };
