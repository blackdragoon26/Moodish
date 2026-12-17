import { clampNumber, makeRecommendationId, normalizeList } from "./contracts.mjs";
import { extractMealIntent, normalizeDietMode, normalizeDiscoveryMode } from "./intent.mjs";
import { expandIntentTokens } from "./swiggy-gateway.mjs";

export async function planPersonalMeal({ request, tasteProfile, swiggy, ai }) {
  const budget = clampNumber(request.maxBudget ?? request.budget, 120, 1000, tasteProfile.budgetComfort || 350);
  const discoveryMode = normalizeDiscoveryMode(request);
  const dietMode = normalizeDietMode(request.dietMode);
  const dietaryRules = resolveRequestRules(request, tasteProfile);
  const allergies = normalizeRules(request.allergies);
  validateDietConstraints(dietMode, dietaryRules);
  const mood = request.mood || "curious";
  const addresses = await swiggy.getAddresses();
  const address = pickAddress(addresses, request.addressLabel, request.addressId);
  const intent = extractMealIntent([mood, request.query].filter(Boolean).join(" "));
  const inferredAddOnKind = inferAddOnIntent(intent);
  const effectiveAddOnKind =
    request.addOnIntent && request.addOnIntent !== "none"
      ? request.addOnIntent
      : inferredAddOnKind !== "none"
        ? inferredAddOnKind
        : "beverage";
  const discovery = await discoverPersonalCandidates({ swiggy, addressId: address.id, intent, dietMode });
  const intentTags = expandIntentTokens(intent.tokens.join(" "));
  const candidates = await hydrateCandidateMenus(discovery.restaurants, swiggy, address.id);
  const ranked = rankRestaurants(candidates, {
    budget,
    discoveryMode,
    dietMode,
    dietaryRules,
    allergies,
    intentTags,
    moodText: mood,
    avoidCuisines: tasteProfile.weeklyCuisineHistory || [],
    likedCuisines: tasteProfile.likedCuisines || [],
    preferredRestaurantId: request.preferredRestaurantId,
    headcount: 1,
    matchTypes: discovery.matchTypes
  }).slice(0, 3);
  const options = await Promise.all(
    ranked.map((restaurant) =>
      optionFromRestaurant(restaurant, swiggy, budget, 1, {
        addressId: address.id,
        intentTags,
        dietaryRules,
        allergies,
        dietMode,
        requestedAddOnKind: effectiveAddOnKind,
        addOnPreferences: request.addOnPreferences || [],
        matchType: discovery.matchTypes.get(restaurant.id) || "broad"
      })
    )
  );
  const explicitAddOnRequest = isExplicitAddOnRequest(effectiveAddOnKind);
  const addOnSatisfiedByRestaurant = explicitAddOnRequest
    ? optionHasRequestedAddOn(options[0], effectiveAddOnKind, request.addOnPreferences)
    : optionHasAccompaniment(options[0]);
  const remainingBudget = Math.max(0, budget - (options[0]?.estimatedTotal || 0));
  const addOns = request.includeInstamartAddOns && !addOnSatisfiedByRestaurant
    ? await complementaryProducts(
        swiggy,
        address.id,
        intent,
        remainingBudget,
        effectiveAddOnKind,
        request.addOnPreferences
      )
    : [];
  const addOnResolution = await resolveAddOnResolution({
    swiggy,
    addressId: address.id,
    option: options[0],
    intent,
    budget,
    remainingBudget,
    requestedAddOnKind: effectiveAddOnKind,
    addOnPreferences: request.addOnPreferences || [],
    includeAddOns: request.includeInstamartAddOns,
    addOnSatisfiedByRestaurant,
    addOns
  });
  const matchNotice =
    intent.hasExplicitDish && !discovery.exactMatch
      ? `No exact ${intent.primaryDish} match was available; these are clearly labelled similar alternatives.`
      : "";
  const aiSummary = await summarizeShortlist(ai, { mode: "solo", options, matchNotice });
  const summary = formatPlanSummary(matchNotice ? `${matchNotice} ${aiSummary.text}` : aiSummary.text);
  const run = {
    recommendationId: makeRecommendationId("solo"),
    mode: "solo",
    address,
    request: {
      ...request,
      addOnIntent: effectiveAddOnKind,
      maxBudget: budget,
      budget,
      dietMode,
      discoveryMode,
      dietaryRules,
      allergies,
      noveltyDeprecated: request.novelty !== undefined
    },
    options,
    addOns,
    addOnResolution,
    summary,
    transparency: {
      dataSource: swiggy.mode,
      moodInput: mood,
      intentTags,
      structuredIntent: intent,
      exactMatch: discovery.exactMatch,
      fallbackQueries: discovery.fallbackQueries,
      searchedRestaurants: discovery.searchedRestaurants,
      candidateRestaurants: candidates.map((restaurant) => restaurant.name),
      searchCoverage: buildSearchCoverage(candidates, swiggy.mode),
      ranking: ranked.map((restaurant) => ({
        restaurantName: restaurant.name,
        cuisine: restaurant.cuisine,
        score: restaurant.score,
        matchType: discovery.matchTypes.get(restaurant.id) || "broad",
        adjustments: restaurant.adjustments
      })),
      instamart: {
        requested: Boolean(request.includeInstamartAddOns),
        dataSource: swiggy.mode,
        count: addOns.length,
        restaurantFirstSatisfied: addOnSatisfiedByRestaurant,
        separateFulfilment: true
      },
      ai: aiSummary.trace
    },
    demo: swiggy.mode === "fixture" ? demoDisclosure() : undefined,
    safety: {
      requiresCartConfirmation: true,
      orderPlacementEnabled: false,
      note: "Cart can be prepared only after recommendation confirmation; real order placement is intentionally gated."
    }
  };
  return run;
}

function isExplicitAddOnRequest(requestedAddOnKind) {
  return ["beverage", "dessert", "side", "complete_meal"].includes(requestedAddOnKind);
}

function inferAddOnIntent(intent) {
  const tokens = new Set([...(intent.tokens || []), ...(intent.attributes || [])]);
  if ([...tokens].some((token) => ["beverage", "drink", "cola", "soda", "juice", "shake"].includes(token))) return "beverage";
  if ([...tokens].some((token) => ["dessert", "sweet"].includes(token))) return "dessert";
  if ([...tokens].some((token) => ["side", "starter", "fries"].includes(token))) return "side";
  return "none";
}

function optionHasRequestedAddOn(option, requestedAddOnKind, preferences = []) {
  const tagsByKind = {
    beverage: ["beverage", "drink", "coffee", "juice"],
    dessert: ["dessert", "sweet"],
    side: ["side", "starter", "fries", "bread"],
    complete_meal: ["side", "beverage", "bread", "fries", "dessert"]
  };
  const wanted = tagsByKind[requestedAddOnKind];
  if (!wanted || !option?.items?.length) return false;
  return option.items
    .slice(1)
    .some((item) => item.tags?.some((tag) => wanted.includes(tag)) && matchesAddOnPreferences(item, preferences));
}

function optionHasAccompaniment(option) {
  return option?.items?.slice(1).some((item) =>
    item.tags?.some((tag) =>
      ["side", "beverage", "drink", "coffee", "juice", "bread", "fries", "dessert", "sweet", "cooling"].includes(tag)
    )
  );
}

export async function planOfficeLunch({ request, teamProfile, swiggy, ai }) {
  const headcount = clampNumber(request.headcount, 2, 15, teamProfile.headcount || 6);
  const budgetPerPerson = clampNumber(request.budgetPerPerson, 120, 2000, teamProfile.budgetPerPerson || 250);
  const totalBudget = headcount * budgetPerPerson;
  const dietaryRules = request.dietaryRules !== undefined ? normalizeRules(request.dietaryRules) : normalizeRules(teamProfile.dietaryRules);
  const dietMode = normalizeDietMode(request.dietMode || (dietaryRules.includes("veg") ? "veg" : "both"));
  const avoidCuisines = mergeRules(teamProfile.cuisineAvoidList, request.cuisineAvoidList);
  const addresses = await swiggy.getAddresses();
  const address = pickAddress(addresses, request.addressLabel);
  const restaurants = await swiggy.searchRestaurants({ addressId: address.id, query: request.query || "office lunch" });
  const intentTags = expandIntentTokens([request.query, "office lunch"].filter(Boolean).join(" "));
  const candidates = await hydrateCandidateMenus(
    await candidatePool({ swiggy, addressId: address.id, matches: restaurants, minOptions: 6 }),
    swiggy,
    address.id
  );
  const participantPreferences = Array.isArray(request.participantPreferences) ? request.participantPreferences : [];
  const participantMenuMatches = participantPreferences.length
    ? (
        await Promise.all(
          participantPreferences.map((participant) =>
            swiggy.searchMenu({
              addressId: address.id,
              query: extractMealIntent(participant.mood || "").exactQuery,
              vegFilter: participant.dietMode === "veg" ? 1 : 0
            })
          )
        )
      ).flat()
    : [];
  const candidateIds = new Set(candidates.map((candidate) => candidate.id));
  const extraCoverageRestaurants = uniqueRestaurants(participantMenuMatches).filter(
    (restaurant) => !candidateIds.has(restaurant.id)
  );
  const coverageCandidates = [
    ...candidates,
    ...(await hydrateCandidateMenus(extraCoverageRestaurants, swiggy, address.id))
  ];
  const ranked = rankRestaurants(candidates, {
    budget: budgetPerPerson,
    discoveryMode: "balanced",
    dietMode,
    dietaryRules,
    allergies: normalizeRules(request.allergies),
    intentTags,
    avoidCuisines,
    likedCuisines: [],
    headcount,
    requiresVegOption: Number(request.vegCount || 0) > 0,
    requiresNonVegOption: Number(request.nonVegCount || 0) > 0,
    matchTypes: new Map()
  }).slice(0, participantPreferences.length ? 6 : 3);
  const baseOptions = await Promise.all(
    ranked.map((restaurant) =>
      optionFromRestaurant(restaurant, swiggy, totalBudget, headcount, {
        addressId: address.id,
        intentTags,
        dietaryRules,
        dietMode,
        vegCount: Number(request.vegCount || 0),
        nonVegCount: Number(request.nonVegCount || 0),
        bothCount: Number(request.bothCount || 0),
        requiresVegOption: Number(request.vegCount || 0) > 0,
        requiresNonVegOption: Number(request.nonVegCount || 0) > 0
      })
    )
  );
  const officeIntent = extractMealIntent(request.query || "office lunch");
  const addOns = await complementaryProducts(swiggy, address.id, officeIntent, totalBudget);
  const coverageOptions = participantPreferences.length
    ? (
        await Promise.all(
          baseOptions.map((option) =>
            buildParticipantCoveragePlan({
              option,
              candidates: coverageCandidates,
              participants: participantPreferences,
              headcount,
              budgetPerPerson,
              totalBudget,
              swiggy,
              addressId: address.id
            })
          )
        )
      ).sort(compareCoveragePlans)
    : baseOptions;
  const singleKitchenPlans = participantPreferences.length
    ? await Promise.all(
        ranked.slice(0, 3).map((restaurant) => {
          const base = baseOptions.find((option) => option.restaurantId === restaurant.id);
          const primaryRestaurant =
            candidates.find((candidate) => candidate.id === restaurant.id) || {
              ...restaurant,
              items: base?.items || []
            };
          return buildSingleKitchenPlan({
            baseOption: base || { ...restaurant, optionId: `${restaurant.id}_single` },
            primaryRestaurant,
            participants: participantPreferences,
            headcount,
            budgetPerPerson,
            totalBudget,
            suggestionCandidates: coverageCandidates
          });
        })
      )
    : [];
  const chosenPlans = participantPreferences.length
    ? selectOfficePlans(coverageOptions, singleKitchenPlans)
    : baseOptions;
  const options = chosenPlans.map((option) => ({
    ...option,
    groupAddOns: addOns
      .map((item) => ({
        ...item,
        quantity: headcount,
        groupTotal: Number(item.price || 0) * headcount,
        suggestionLabel: `${headcount} for the team`
      }))
      .filter((item) => Number(option.estimatedTotal || 0) + item.groupTotal <= totalBudget)
      .slice(0, 3)
  }));
  const aiSummary = await summarizeShortlist(ai, {
    mode: "office",
    options: options.map(({ coverage, ...option }) => ({
      ...option,
      coverageSummary: coverage
        ? {
            totalParticipants: coverage.totalParticipants,
            satisfiedCount: coverage.satisfiedCount,
            compromiseCount: coverage.compromiseCount
          }
        : undefined
    }))
  });
  const topCoverage = options[0]?.coverage;
  const coverageSummary = topCoverage
    ? `${topCoverage.satisfiedCount}/${topCoverage.totalParticipants} requests matched to an available item`
    : null;
  const run = {
    recommendationId: makeRecommendationId("office"),
    mode: "office",
    address,
    request: { ...request, headcount, budgetPerPerson, totalBudget, dietaryRules, dietMode, avoidCuisines },
    options: options.map((option) => ({ ...option, addOns: addOns.slice(0, 2) })),
    addOns,
    summary: coverageSummary ? `${coverageSummary}. ${aiSummary.text}` : aiSummary.text,
    transparency: {
      dataSource: swiggy.mode,
      moodInput: request.query || "office lunch",
      intentTags,
      searchedRestaurants: restaurants.map((restaurant) => restaurant.name),
      candidateRestaurants: candidates.map((restaurant) => restaurant.name),
      searchCoverage: buildSearchCoverage(candidates, swiggy.mode),
      participantCoverage: topCoverage || undefined,
      ranking: ranked.map((restaurant) => ({
        restaurantName: restaurant.name,
        cuisine: restaurant.cuisine,
        score: restaurant.score
      })),
      ai: aiSummary.trace
    },
    demo: swiggy.mode === "fixture" ? demoDisclosure() : undefined,
    safety: {
      requiresCartConfirmation: true,
      groupPaymentSupported: false,
      scheduledDeliverySupported: false,
      note: "V1 creates immediate confirmed carts only; group payment and scheduled delivery are not assumed."
    }
  };
  return run;
}

const STATUS_LABELS = {
  covered: "Covered",
  instamart_only: "Instamart only",
  needs_swap: "Needs a swap",
  no_safe_match: "No safe match",
  no_reply: "No reply yet"
};

const RULE_LABELS = {
  veg: "Veg",
  vegan: "Vegan",
  jain: "Jain",
  "no-onion-garlic": "No onion or garlic",
  "high-protein": "High protein",
  "low-carb": "Low carb"
};

async function buildParticipantCoveragePlan({
  option,
  candidates,
  participants,
  headcount,
  budgetPerPerson,
  totalBudget,
  swiggy,
  addressId
}) {
  const primaryRestaurant = candidates.find((candidate) => candidate.id === option.restaurantId);
  const nearbyRestaurants = [
    primaryRestaurant,
    ...candidates.filter((candidate) => candidate.id !== option.restaurantId)
  ].filter(Boolean);
  const assignments = [];

  for (const participant of participants) {
    const exactFood = findParticipantFoodMatch(nearbyRestaurants, participant, budgetPerPerson);
    if (exactFood) {
      assignments.push({
        participantId: participant.participantId,
        request: participant.mood || "No specific craving",
        status: "covered",
        source: "food",
        restaurantId: exactFood.restaurant.id,
        restaurantName: exactFood.restaurant.name,
        item: exactFood.item,
        note:
          exactFood.restaurant.id === option.restaurantId
            ? `Matched at ${exactFood.restaurant.name}`
            : `Matched through a disclosed split from ${exactFood.restaurant.name}`
      });
      continue;
    }

    const instamartMatch = await findParticipantInstamartMatch(
      swiggy,
      addressId,
      participant,
      budgetPerPerson
    );
    if (instamartMatch) {
      assignments.push({
        participantId: participant.participantId,
        request: participant.mood || "No specific craving",
        status: "instamart_only",
        source: "instamart",
        product: instamartMatch,
        note: `${instamartMatch.name} is available through a separate Instamart fulfilment`
      });
      continue;
    }

    const fallback = findCompatibleFallback(primaryRestaurant?.items || [], participant, budgetPerPerson);
    assignments.push({
      participantId: participant.participantId,
      request: participant.mood || "No specific craving",
      status: fallback ? "needs_swap" : "no_safe_match",
      source: fallback ? "food" : "unavailable",
      restaurantId: fallback ? primaryRestaurant.id : undefined,
      restaurantName: fallback ? primaryRestaurant.name : undefined,
      item: fallback || undefined,
      note: fallback
        ? `No nearby Food or Instamart result matched “${participant.mood}”; ${fallback.name} is only a dietary-safe fallback`
        : `No nearby Food or Instamart result can safely satisfy this request`
    });
  }

  const unanswered = Math.max(0, headcount - participants.length);
  const defaultItem = pickAffordableDefaultItem(option.items || [], budgetPerPerson);
  let assignedTotal = assignments.reduce(
    (sum, assignment) => sum + Number(assignment.item?.price || 0) + Number(assignment.product?.price || 0),
    0
  );
  for (let index = 0; index < unanswered; index += 1) {
    const canReserveDefault =
      defaultItem && assignedTotal + Number(defaultItem.price || 0) <= totalBudget;
    const defaultPrice = canReserveDefault ? Number(defaultItem.price || 0) : 0;
    assignedTotal += defaultPrice;
    assignments.push({
      participantId: `Awaiting response ${index + 1}`,
      request: "No response received",
      status: "no_reply",
      source: canReserveDefault ? "food" : "unavailable",
      restaurantId: canReserveDefault ? option.restaurantId : undefined,
      restaurantName: canReserveDefault ? option.restaurantName : undefined,
      item: canReserveDefault ? defaultItem : undefined,
      note: canReserveDefault
        ? "A default serving is reserved; the manager should review this before approval"
        : "No affordable default serving is available; the manager should choose before approval"
    });
  }

  const plan = finalizeCoveragePlan({
    optionId: `${option.optionId}_coverage`,
    baseOption: option,
    assignments,
    participants,
    headcount,
    budgetPerPerson,
    totalBudget
  });
  plan.swapSuggestions = generateSwapSuggestions({
    option: plan,
    assignments: plan.planAssignments,
    participants,
    headcount,
    budgetPerPerson,
    totalBudget,
    candidates: nearbyRestaurants
  });
  return plan;
}

function buildSingleKitchenPlan({
  baseOption,
  primaryRestaurant,
  participants,
  headcount,
  budgetPerPerson,
  totalBudget,
  suggestionCandidates = []
}) {
  const menuItems = primaryRestaurant?.items || [];
  const assignments = [];
  for (const participant of participants) {
    const match = menuItems.find(
      (item) =>
        Number(item.price || 0) <= budgetPerPerson &&
        participantCravingFoodMatch(item, participant)
    );
    if (match) {
      assignments.push({
        participantId: participant.participantId,
        request: participant.mood || "No specific craving",
        status: "covered",
        source: "food",
        restaurantId: primaryRestaurant.id,
        restaurantName: primaryRestaurant.name,
        item: match,
        note: `Matched at ${primaryRestaurant.name} only`
      });
      continue;
    }
    const fallback = findCompatibleFallback(menuItems, participant, budgetPerPerson);
    assignments.push({
      participantId: participant.participantId,
      request: participant.mood || "No specific craving",
      status: fallback ? "needs_swap" : "no_safe_match",
      source: fallback ? "food" : "unavailable",
      restaurantId: fallback ? primaryRestaurant.id : undefined,
      restaurantName: fallback ? primaryRestaurant.name : undefined,
      item: fallback || undefined,
      note: fallback
        ? `One-kitchen plan: ${fallback.name} is a dietary-safe fallback; no single dish at ${primaryRestaurant.name} matched “${participant.mood}”`
        : `One-kitchen plan: no dish at ${primaryRestaurant.name} safely satisfies this request`
    });
  }
  const unanswered = Math.max(0, headcount - participants.length);
  const defaultItem = pickAffordableDefaultItem(menuItems, budgetPerPerson);
  let assignedTotal = assignments.reduce(
    (sum, assignment) => sum + Number(assignment.item?.price || 0) + Number(assignment.product?.price || 0),
    0
  );
  for (let index = 0; index < unanswered; index += 1) {
    const canReserveDefault =
      defaultItem && assignedTotal + Number(defaultItem.price || 0) <= totalBudget;
    const defaultPrice = canReserveDefault ? Number(defaultItem.price || 0) : 0;
    assignedTotal += defaultPrice;
    assignments.push({
      participantId: `Awaiting response ${index + 1}`,
      request: "No response received",
      status: "no_reply",
      source: canReserveDefault ? "food" : "unavailable",
      restaurantId: canReserveDefault ? primaryRestaurant.id : undefined,
      restaurantName: canReserveDefault ? primaryRestaurant.name : undefined,
      item: canReserveDefault ? defaultItem : undefined,
      note: canReserveDefault
        ? "A default serving is reserved; the manager should review this before approval"
        : "No affordable default serving is available; the manager should choose before approval"
    });
  }
  const optionId = baseOption.optionId ? `${baseOption.optionId}_single` : `${primaryRestaurant.id}_single`;
  const plan = finalizeCoveragePlan({
    optionId,
    baseOption: { ...baseOption, restaurantId: primaryRestaurant.id, restaurantName: primaryRestaurant.name, cuisine: primaryRestaurant.cuisine, rating: primaryRestaurant.rating, distanceKm: primaryRestaurant.distanceKm },
    assignments,
    participants,
    headcount,
    budgetPerPerson,
    totalBudget,
    singleKitchen: true
  });
  plan.swapSuggestions = generateSwapSuggestions({
    option: plan,
    assignments: plan.planAssignments,
    participants,
    headcount,
    budgetPerPerson,
    totalBudget,
    candidates: [primaryRestaurant, ...suggestionCandidates.filter((candidate) => candidate.id !== primaryRestaurant.id)]
  });
  return plan;
}

function selectOfficePlans(coverageOptions = [], singleKitchenOptions = []) {
  const rankedPlans = [...coverageOptions].sort(compareCoveragePlans);
  const seen = new Set();
  const plans = [];
  const add = (option, strategy, planLabel, planLabelDetail) => {
    if (!option || plans.length >= 3) return false;
    const signature = planSignature(option);
    if (seen.has(signature)) return false;
    seen.add(signature);
    plans.push({ ...option, strategy, planLabel, planLabelDetail });
    return true;
  };
  const best = rankedPlans[0];
  add(best, "best_match", "Best match", "Most people fully covered");
  const sortedSingleKitchen = [...singleKitchenOptions].sort(compareCoveragePlans);
  const allPool = [best, ...rankedPlans, ...sortedSingleKitchen].filter(Boolean);
  const cheapestOverall = [...allPool].sort(
    (a, b) => Number(a.estimatedTotal || 0) - Number(b.estimatedTotal || 0) || compareCoveragePlans(a, b)
  )[0];
  const cheapestIsBest = cheapestOverall && best && planSignature(cheapestOverall) === planSignature(best);
  if (cheapestOverall && !cheapestIsBest) {
    if (cheapestOverall.strategy === "one_kitchen" || sortedSingleKitchen.includes(cheapestOverall)) {
      add(cheapestOverall, "one_kitchen", "Cheapest · one kitchen", "Lowest total cost, single Food restaurant; may need more swaps");
    } else {
      add(cheapestOverall, "cheapest", "Cheapest", "Lowest total cost");
    }
  }
  const oneKitchen = sortedSingleKitchen.find((option) => !seen.has(planSignature(option)));
  if (oneKitchen) add(oneKitchen, "one_kitchen", "One kitchen", "Single Food restaurant; may need more swaps");
  if (plans.length < 2) {
    for (const option of rankedPlans) {
      if (plans.length >= 2) break;
      add(option, "alternative", "Alternative", "Different restaurant mix");
    }
  }
  return plans;
}

function planSignature(option) {
  const food = (option.items || [])
    .map((item) => `${item.restaurantId}:${item.itemId}:${item.quantity}`)
    .sort()
    .join("|");
  const instamart = (option.instamartItems || [])
    .map((item) => `${item.productId}:${item.quantity}`)
    .sort()
    .join("|");
  return `${food}#${instamart}`;
}

function finalizeCoveragePlan({
  optionId,
  baseOption,
  assignments,
  participants = [],
  headcount,
  budgetPerPerson,
  totalBudget,
  singleKitchen = false
}) {
  const participantById = new Map((participants || []).map((participant) => [participant.participantId, participant]));
  const finalizedAssignments = assignments.map((assignment) => ({
    ...assignment,
    statusLabel: STATUS_LABELS[assignment.status] || assignment.status,
    rules: buildParticipantRuleChecks(participantById.get(assignment.participantId), assignment)
  }));
  const foodItems = groupFoodAssignments(finalizedAssignments);
  const instamartItems = groupInstamartAssignments(finalizedAssignments);
  const foodSources = uniqueFoodSources(foodItems);
  const foodTotal = foodItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const instamartTotal = instamartItems.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const totalParticipants = finalizedAssignments.length;
  const coveredCount = finalizedAssignments.filter((assignment) => assignment.status === "covered").length;
  const instamartOnlyCount = finalizedAssignments.filter((assignment) => assignment.status === "instamart_only").length;
  const needsSwapCount = finalizedAssignments.filter((assignment) => assignment.status === "needs_swap").length;
  const noSafeMatchCount = finalizedAssignments.filter((assignment) => assignment.status === "no_safe_match").length;
  const noReplyCount = finalizedAssignments.filter((assignment) => assignment.status === "no_reply").length;
  const estimatedTotal = foodTotal + instamartTotal;
  const withinBudget = estimatedTotal <= totalBudget;
  const splitOrder = foodSources.length > 1;
  const usesInstamart = instamartItems.length > 0;
  const unmetCount = needsSwapCount + noSafeMatchCount + instamartOnlyCount + noReplyCount;
  const matchType =
    coveredCount === totalParticipants && totalParticipants > 0
      ? splitOrder || usesInstamart
        ? "full_coverage_split"
        : "full_coverage"
      : needsSwapCount + noSafeMatchCount > 0
        ? "compromise"
        : "partial_coverage";
  const headline = coverageHeadline({
    coveredCount,
    totalParticipants,
    needsSwapCount,
    noSafeMatchCount,
    instamartOnlyCount,
    noReplyCount
  });

  return {
    ...baseOption,
    optionId,
    cuisine: splitOrder ? `${baseOption.cuisine} · split fulfilment` : baseOption.cuisine,
    items: foodItems,
    instamartItems,
    foodSources,
    splitOrder,
    usesInstamart,
    foodTotal,
    instamartTotal,
    estimatedTotal,
    matchType,
    coverage: {
      totalParticipants,
      coveredCount,
      instamartOnlyCount,
      needsSwapCount,
      noSafeMatchCount,
      noReplyCount,
      satisfiedCount: coveredCount,
      compromiseCount: needsSwapCount + noSafeMatchCount,
      unansweredCount: noReplyCount,
      withinBudget,
      headline,
      participants: finalizedAssignments.map(({ item, product, ...assignment }) => ({
        ...assignment,
        matchedItem: item?.name || product?.name || null
      }))
    },
    planAssignments: finalizedAssignments.map((assignment) => ({
      ...assignment,
      item: assignment.item ? { ...assignment.item } : undefined,
      product: assignment.product ? { ...assignment.product } : undefined
    })),
    reasons: [
      `${coveredCount}/${totalParticipants} participants fully covered`,
      splitOrder ? `${foodSources.length} restaurants are required` : `One restaurant covers the Food order`,
      usesInstamart ? `Instamart supplies ${instamartItems.map((item) => item.name).join(", ")}` : null
    ].filter(Boolean),
    tradeoffs: [
      singleKitchen && !splitOrder ? "Single-kitchen plan may need more swaps" : null,
      needsSwapCount ? `${needsSwapCount} participant request${needsSwapCount === 1 ? "" : "s"} ${needsSwapCount === 1 ? "needs" : "need"} a swap` : null,
      noSafeMatchCount ? `${noSafeMatchCount} participant request${noSafeMatchCount === 1 ? "" : "s"} ${noSafeMatchCount === 1 ? "has" : "have"} no safe match` : null,
      instamartOnlyCount ? `${instamartOnlyCount} participant only gets an Instamart item` : null,
      noReplyCount ? `${noReplyCount} participant${noReplyCount === 1 ? " has" : "s have"} not replied` : null,
      splitOrder ? "Multiple Food fulfilments are required" : null,
      usesInstamart ? "Instamart is a separate fulfilment" : null,
      withinBudget ? "Within the group budget ceiling" : "Above the group budget ceiling"
    ].filter(Boolean)
  };
}

function coverageHeadline({ coveredCount, totalParticipants, needsSwapCount, noSafeMatchCount, instamartOnlyCount, noReplyCount }) {
  const parts = [];
  if (needsSwapCount) parts.push(`${needsSwapCount} ${needsSwapCount === 1 ? "needs" : "need"} a swap`);
  if (noSafeMatchCount) parts.push(`${noSafeMatchCount} no safe match`);
  if (instamartOnlyCount) parts.push(`${instamartOnlyCount} Instamart only`);
  if (noReplyCount) parts.push(`${noReplyCount} no reply`);
  return `${coveredCount} of ${totalParticipants} covered${parts.length ? ` · ${parts.join(" · ")}` : ""}`;
}

function buildParticipantRuleChecks(participant, assignment) {
  if (!participant) return [];
  const checks = [];
  const item = assignment.item;
  const product = assignment.product;
  const tags = item?.tags || [];
  const text = [item?.name || product?.name || "", ...(item?.tags || []), ...(product?.tags || [])].join(" ").toLowerCase();
  const isInstamart = !item && Boolean(product);
  const noItem = !item && !product;
  const noItemDetail = "Not checked: no item assigned";
  const labelForRule = (rule) => RULE_LABELS[rule] || rule;
  const pushDietCheck = (rule, pass, detail) => {
    checks.push({ rule, label: labelForRule(rule), pass, detail });
  };
  if (participant.dietMode === "veg") {
    if (noItem) pushDietCheck("veg", null, noItemDetail);
    else if (isInstamart) {
      const pass = productSatisfiesRule(product, "veg");
      pushDietCheck("veg", pass, pass ? `${product.name} carries the veg tag` : `${product.name} is not marked veg`);
    } else {
      const pass = !tags.includes("non-veg") && !tags.includes("egg");
      pushDietCheck("veg", pass, pass ? "Veg item" : "Item is non-veg or contains egg");
    }
  }
  if (participant.dietMode === "non_veg") {
    if (noItem) pushDietCheck("non-veg", null, noItemDetail);
    else if (isInstamart) {
      const pass = productSatisfiesRule(product, "non-veg");
      pushDietCheck("non-veg", pass, pass ? `${product.name} carries the non-veg tag` : `${product.name} is not marked non-veg`);
    } else {
      const pass = tags.includes("non-veg");
      pushDietCheck("non-veg", pass, pass ? "Non-veg item" : "Item is not a meat dish");
    }
  }
  for (const rule of participant.dietaryRules || []) {
    if (noItem) {
      pushDietCheck(rule, null, noItemDetail);
      continue;
    }
    if (isInstamart) {
      const pass = productSatisfiesRule(product, rule);
      pushDietCheck(rule, pass, pass ? `${product.name} carries the ${rule} tag` : `${product.name} does not carry the ${rule} tag`);
      continue;
    }
    let pass = true;
    if (rule === "vegan") pass = tags.includes("vegan");
    else if (rule === "veg") pass = !tags.includes("non-veg") && !tags.includes("egg");
    else if (rule === "no-onion-garlic") pass = tags.includes("no-onion-garlic");
    else pass = tags.includes(rule);
    pushDietCheck(rule, pass, pass ? `${item?.name || "Item"} carries the ${rule} tag` : `${item?.name || "Item"} does not carry the ${rule} tag`);
  }
  for (const allergy of participant.allergies || []) {
    if (noItem) {
      checks.push({
        rule: `allergy:${allergy}`,
        label: `Allergy: ${allergy}`,
        pass: null,
        detail: noItemDetail
      });
      continue;
    }
    const pass = !text.includes(String(allergy).toLowerCase());
    checks.push({
      rule: `allergy:${allergy}`,
      label: `Allergy: ${allergy}`,
      pass,
      detail: pass ? `No ${allergy} in item name or tags` : `${allergy} found in item name or tags`
    });
  }
  return checks;
}

function compareCoveragePlans(a, b) {
  const aUnmet = (a.coverage?.needsSwapCount || 0) + (a.coverage?.noSafeMatchCount || 0) + (a.coverage?.instamartOnlyCount || 0) + (a.coverage?.noReplyCount || 0);
  const bUnmet = (b.coverage?.needsSwapCount || 0) + (b.coverage?.noSafeMatchCount || 0) + (b.coverage?.instamartOnlyCount || 0) + (b.coverage?.noReplyCount || 0);
  return (
    (b.coverage?.coveredCount || 0) - (a.coverage?.coveredCount || 0) ||
    aUnmet - bUnmet ||
    Number(a.estimatedTotal || 0) - Number(b.estimatedTotal || 0) ||
    Number(b.score || 0) - Number(a.score || 0)
  );
}

const SWAP_TYPE_RANK = { swap_item: 0, add_kitchen: 1, raise_budget: 2, safe_alternative: 3 };

function generateSwapSuggestions({
  option,
  assignments,
  participants,
  headcount,
  budgetPerPerson,
  totalBudget,
  candidates = []
}) {
  const byId = new Map((participants || []).map((participant) => [participant.participantId, participant]));
  const includedRestaurants = new Set((option.foodSources || []).map((source) => source.restaurantId));
  const suggestions = [];
  for (const assignment of assignments) {
    if (!["needs_swap", "no_safe_match", "instamart_only"].includes(assignment.status)) continue;
    const participant = byId.get(assignment.participantId);
    if (!participant) continue;
    const currentItem = assignment.item || assignment.product;
    const currentPrice = Number(currentItem?.price || 0);
    const currentRelevance = assignment.item ? participantCravingRelevance(assignment.item, participant.mood) : 0;
    const optionsForPerson = [];
    for (const restaurant of candidates) {
      for (const item of restaurant.items || []) {
        if (!participantItemCompatible(item, participant)) continue;
        const cravingMatch = participantCravingFoodMatch(item, participant);
        const relevance = participantCravingRelevance(item, participant.mood);
        const accompaniment = isAccompanimentOnly(item, { intentTags: [] });
        const rawMatch = participantCravingMatches(item, participant.mood);
        if (accompaniment && !rawMatch) continue;
        if (assignment.status === "instamart_only" && !cravingMatch) continue;
        if (!cravingMatch && relevance < currentRelevance) continue;
        if (assignment.item && assignment.item.itemId === item.itemId && assignment.restaurantId === restaurant.id) continue;
        const sameKitchen = restaurant.id === assignment.restaurantId || includedRestaurants.has(restaurant.id);
        const itemPrice = Number(item.price || 0);
        let type;
        if (cravingMatch && itemPrice <= budgetPerPerson) type = sameKitchen ? "swap_item" : "add_kitchen";
        else if (cravingMatch && itemPrice > budgetPerPerson) type = "raise_budget";
        else type = "safe_alternative";
        const coversParticipant = cravingMatch;
        const nextStatus = coversParticipant ? "covered" : "needs_swap";
        const priceDelta = itemPrice - currentPrice;
        const newEstimatedTotal = option.estimatedTotal + priceDelta;
        if (type !== "raise_budget" && (itemPrice > budgetPerPerson || newEstimatedTotal > totalBudget)) continue;
        const newBudgetPerPerson = type === "raise_budget" ? Number(item.price || 0) : budgetPerPerson;
        const newTotalBudget = type === "raise_budget" ? Number(item.price || 0) * headcount : totalBudget;
        const countsAfter = countsAfterAssignmentChange(option.coverage, assignment.status, nextStatus);
        const suggestion = {
          suggestionId: `swap:${option.optionId}:${assignment.participantId}:${item.itemId}`,
          participantId: assignment.participantId,
          mood: participant.mood || "",
          type,
          coversParticipant,
          from: currentItem
            ? {
                itemId: assignment.item?.itemId || null,
                productId: assignment.product?.productId || null,
                name: currentItem.name,
                price: currentPrice,
                restaurantName: assignment.restaurantName || "Instamart",
                source: assignment.source
              }
            : null,
          to: {
            itemId: item.itemId,
            name: item.name,
            price: Number(item.price || 0),
            restaurantId: restaurant.id,
            restaurantName: restaurant.name,
            item: { ...item }
          },
          priceDelta,
          newEstimatedTotal,
          withinBudgetAfter: newEstimatedTotal <= newTotalBudget,
          budgetIncreasePerPerson: type === "raise_budget" ? Number(item.price || 0) - budgetPerPerson : 0,
          newBudgetPerPerson,
          coveredAfter: countsAfter.coveredCount,
          headlineAfter: coverageHeadline(countsAfter)
        };
        suggestion.message = swapSuggestionMessage(suggestion, participant.mood);
        optionsForPerson.push(suggestion);
      }
    }
    optionsForPerson.sort(
      (a, b) =>
        Number(b.coversParticipant) - Number(a.coversParticipant) ||
        SWAP_TYPE_RANK[a.type] - SWAP_TYPE_RANK[b.type] ||
        a.priceDelta - b.priceDelta ||
        a.to.name.localeCompare(b.to.name)
    );
    const seenTargets = new Set();
    let addedForPerson = 0;
    for (const suggestion of optionsForPerson) {
      if (addedForPerson >= 2 || suggestions.length >= 6) break;
      const key = `${suggestion.type === "safe_alternative" ? "safe" : "cover"}:${suggestion.to.itemId}`;
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);
      suggestions.push(suggestion);
      addedForPerson += 1;
    }
  }
  return suggestions;
}

function countsAfterAssignmentChange(coverage, oldStatus, newStatus) {
  const counts = {
    coveredCount: coverage.coveredCount,
    totalParticipants: coverage.totalParticipants,
    needsSwapCount: coverage.needsSwapCount,
    noSafeMatchCount: coverage.noSafeMatchCount,
    instamartOnlyCount: coverage.instamartOnlyCount,
    noReplyCount: coverage.noReplyCount
  };
  const field = (status) => {
    if (status === "covered") return "coveredCount";
    if (status === "needs_swap") return "needsSwapCount";
    if (status === "no_safe_match") return "noSafeMatchCount";
    if (status === "instamart_only") return "instamartOnlyCount";
    if (status === "no_reply") return "noReplyCount";
    return null;
  };
  const oldField = field(oldStatus);
  const newField = field(newStatus);
  if (oldField) counts[oldField] = Math.max(0, counts[oldField] - 1);
  if (newField) counts[newField] += 1;
  return counts;
}

function swapSuggestionMessage(suggestion, mood) {
  const target = `${suggestion.to.name} at ${suggestion.to.restaurantName}`;
  const delta =
    suggestion.priceDelta === 0
      ? "no cost change"
      : `${suggestion.priceDelta > 0 ? "+" : "-"}₹${Math.abs(suggestion.priceDelta)}`;
  if (suggestion.type === "raise_budget") {
    return `Raise budget by ₹${suggestion.budgetIncreasePerPerson} per person (to ₹${suggestion.newBudgetPerPerson}) to cover ${suggestion.participantId} with ${target}.`;
  }
  if (suggestion.type === "safe_alternative") {
    return `${suggestion.participantId} still needs a swap: no exact match nearby; safe alternative is ${target} (${delta}).`;
  }
  const kitchenNote = suggestion.type === "add_kitchen" ? " as a second kitchen" : "";
  return `Swap in ${target}${kitchenNote} for ${suggestion.participantId} (${delta}) — covers their request.`;
}

export function applySwapToOption({ option, suggestion, participants = [], headcount, budgetPerPerson, totalBudget }) {
  const assignments = (option.planAssignments || []).map((assignment) => ({ ...assignment }));
  const index = assignments.findIndex((assignment) => assignment.participantId === suggestion.participantId);
  if (index === -1) {
    const error = new Error("The participant for this swap is no longer in the plan");
    error.status = 409;
    throw error;
  }
  const target = suggestion.to;
  const targetPrice = Number(target.price || 0);
  const raisesBudget = suggestion.type === "raise_budget" && targetPrice > Number(budgetPerPerson || 0);
  const newBudgetPerPerson = raisesBudget ? targetPrice : Number(budgetPerPerson || 0);
  const newTotalBudget = raisesBudget
    ? Math.max(Number(totalBudget || 0), newBudgetPerPerson * headcount)
    : Number(totalBudget || 0);
  const effectiveType = raisesBudget
    ? "raise_budget"
    : suggestion.type === "raise_budget"
      ? "swap_item"
      : suggestion.type;
  const previous = assignments[index];
  assignments[index] = {
    participantId: previous.participantId,
    request: previous.request,
    status: suggestion.coversParticipant ? "covered" : "needs_swap",
    source: "food",
    restaurantId: target.restaurantId,
    restaurantName: target.restaurantName,
    item: { ...target.item },
    note: suggestion.coversParticipant
      ? `Swapped in ${target.item.name} at ${target.restaurantName}`
      : `Safe swap to ${target.item.name} at ${target.restaurantName}; still not an exact match`
  };
  const version = (option.version || 1) + 1;
  const rebuilt = finalizeCoveragePlan({
    optionId: `${option.optionId}_v${version}`,
    baseOption: {
      restaurantId: option.restaurantId,
      restaurantName: option.restaurantName,
      cuisine: option.cuisine,
      rating: option.rating,
      distanceKm: option.distanceKm,
      score: option.score,
      matchType: option.matchType
    },
    assignments,
    participants,
    headcount,
    budgetPerPerson: newBudgetPerPerson,
    totalBudget: newTotalBudget,
    singleKitchen: option.strategy === "one_kitchen"
  });
  rebuilt.version = version;
  rebuilt.parentOptionId = option.optionId;
  rebuilt.strategy = option.strategy;
  rebuilt.appliedSwaps = [
    ...(option.appliedSwaps || []),
    {
      suggestionId: suggestion.suggestionId,
      participantId: suggestion.participantId,
      type: effectiveType,
      from: suggestion.from,
      to: suggestion.to,
      priceDelta: suggestion.priceDelta,
      budgetIncreasePerPerson: raisesBudget ? newBudgetPerPerson - Number(budgetPerPerson || 0) : 0
    }
  ];
  const baseLabel = String(option.planLabel || "Plan").replace(/ \+ swap$/, "");
  if (option.strategy === "one_kitchen" && rebuilt.splitOrder) {
    rebuilt.planLabel = "One kitchen + swap";
    rebuilt.planLabelDetail = `Updated with a swap · now split across ${rebuilt.foodSources.length} kitchens`;
  } else if (option.strategy === "one_kitchen") {
    rebuilt.planLabel = `${baseLabel} + swap`;
    rebuilt.planLabelDetail = "Updated with a swap · still one kitchen";
  } else {
    rebuilt.planLabel = `${baseLabel} + swap`;
    rebuilt.planLabelDetail = `Updated with a swap · ${rebuilt.coverage.headline}`;
  }
  assertPlanBudget(rebuilt.planAssignments, rebuilt.estimatedTotal, newBudgetPerPerson, newTotalBudget, "Swap");
  rebuilt.budgetPerPerson = newBudgetPerPerson;
  rebuilt.totalBudget = newTotalBudget;
  rebuilt.groupAddOns = (option.groupAddOns || []).filter(
    (item) => rebuilt.estimatedTotal + Number(item.groupTotal || 0) <= newTotalBudget
  );
  rebuilt.swapSuggestions = refreshSwapSuggestions({
    previous: option.swapSuggestions || [],
    applied: suggestion,
    rebuilt,
    headcount,
    newBudgetPerPerson,
    newTotalBudget
  });
  return rebuilt;
}

function refreshSwapSuggestions({ previous, applied, rebuilt, headcount, newBudgetPerPerson, newTotalBudget }) {
  const suggestions = [];
  for (const suggestion of previous) {
    if (suggestion.suggestionId === applied.suggestionId) continue;
    const participantView = rebuilt.coverage.participants.find(
      (participant) => participant.participantId === suggestion.participantId
    );
    if (!participantView || participantView.status === "covered") continue;
    const next = { ...suggestion };
    if (next.participantId === applied.participantId) {
      if (next.to.itemId === applied.to.itemId) continue;
      next.from = {
        itemId: applied.to.itemId,
        name: applied.to.name,
        price: applied.to.price,
        restaurantName: applied.to.restaurantName,
        source: "food"
      };
      next.priceDelta = Number(next.to.price) - Number(applied.to.price);
    }
    const countsAfter = countsAfterAssignmentChange(
      rebuilt.coverage,
      participantView.status,
      next.coversParticipant ? "covered" : "needs_swap"
    );
    next.coveredAfter = countsAfter.coveredCount;
    next.headlineAfter = coverageHeadline(countsAfter);
    if (next.type === "raise_budget") {
      const increase = Number(next.to.price) - newBudgetPerPerson;
      if (increase <= 0) {
        next.type = "swap_item";
        next.budgetIncreasePerPerson = 0;
        next.newBudgetPerPerson = newBudgetPerPerson;
      } else {
        next.budgetIncreasePerPerson = increase;
        next.newBudgetPerPerson = Number(next.to.price);
      }
    }
    next.newEstimatedTotal = rebuilt.estimatedTotal + Number(next.priceDelta || 0);
    const nextTotalCeiling =
      next.type === "raise_budget" ? Number(next.newBudgetPerPerson) * headcount : newTotalBudget;
    if (next.type !== "raise_budget" && Number(next.to.price || 0) > newBudgetPerPerson) continue;
    if (next.newEstimatedTotal > nextTotalCeiling) continue;
    next.withinBudgetAfter = true;
    next.message = swapSuggestionMessage(next, next.mood);
    suggestions.push(next);
  }
  return suggestions;
}

function findParticipantFoodMatch(restaurants, participant, budgetPerPerson) {
  for (const restaurant of restaurants) {
    const item = (restaurant.items || []).find(
      (candidate) =>
        Number(candidate.price || 0) <= budgetPerPerson &&
        participantCravingMatches(candidate, participant.mood) &&
        participantCravingFoodMatch(candidate, participant)
    );
    if (item) return { restaurant, item };
  }
  return null;
}

async function findParticipantInstamartMatch(swiggy, addressId, participant, budgetPerPerson) {
  const mood = String(participant.mood || "").trim();
  if (!mood) return null;
  const queries = [extractMealIntent(mood).exactQuery, ...expandIntentTokens(mood)]
    .filter(Boolean)
    .flatMap((query) => [query, String(query).replace(/s$/i, "")]);
  for (const query of [...new Set(queries)]) {
    const products = await swiggy.searchProducts({ addressId, query });
    const match = (products || []).find(
      (product) =>
        Number(product.price || 0) <= budgetPerPerson &&
        participantCravingMatches(product, mood) &&
        participantProductCompatible(product, participant)
    );
    if (match) return match;
  }
  return null;
}

function participantCravingTokens(mood) {
  const normalizedMood = String(mood || "").trim();
  if (!normalizedMood) return [];
  const intent = extractMealIntent(normalizedMood);
  const attributeSet = new Set(intent.attributes || []);
  const wanted = new Set(
    intent.primaryDish
      ? [intent.primaryDish]
      : (intent.tokens || []).filter(
          (token) =>
            !attributeSet.has(token) &&
            !["office", "lunch", "meal", "team", "something", "anything"].includes(token)
        )
  );
  if (!wanted.size) {
    for (const token of intent.attributes || []) wanted.add(token);
  }
  const cravingSynonyms = {
    cheesy: ["cheesy", "cheese", "paneer"],
    comforting: ["comforting", "comfort"],
    creamy: ["creamy", "cream"],
    smoky: ["smoky", "smoke"],
    crunchy: ["crunchy", "crunch"],
    fruity: ["fruity", "fruit", "fruits"]
  };
  for (const token of [...wanted]) {
    for (const variant of cravingSynonyms[String(token).toLowerCase()] || []) wanted.add(variant);
  }
  return [...wanted];
}

const ACCOMPANIMENT_TOKENS = new Set([
  "cold", "drink", "beverage", "coffee", "juice", "shake", "side", "fries", "dessert", "sweet", "raita",
  "cooling", "cola", "soda", "water", "mint"
]);

function participantCravingFoodMatch(item, participant) {
  if (!participantItemCompatible(item, participant)) return false;
  if (!participantCravingMatches(item, participant.mood)) return false;
  if (isAccompanimentOnly(item, { intentTags: [] })) return false;
  return true;
}

function participantCravingMatches(item, mood) {
  const normalizedMood = String(mood || "").trim();
  if (!normalizedMood) return true;
  const wanted = participantCravingTokens(normalizedMood);
  const itemText = [item.name, ...(item.tags || [])].join(" ").toLowerCase().replaceAll("-", " ");
  return wanted.some((token) => {
    const normalized = String(token).replaceAll("-", " ");
    return itemText.includes(normalized) || itemText.includes(normalized.replace(/s$/i, ""));
  });
}

function participantCravingRelevance(item, mood) {
  const normalizedMood = String(mood || "").trim();
  if (!normalizedMood) return 0;
  const wanted = participantCravingTokens(normalizedMood);
  const itemText = [item.name, ...(item.tags || [])].join(" ").toLowerCase().replaceAll("-", " ");
  return wanted.filter((token) => {
    const normalized = String(token).replaceAll("-", " ");
    return itemText.includes(normalized) || itemText.includes(normalized.replace(/s$/i, ""));
  }).length;
}

export function participantItemCompatible(item, participant) {
  return filterCompatibleItems([item], {
    dietMode: participant.dietMode,
    dietaryRules: participant.dietaryRules || [],
    allergies: participant.allergies || []
  }).length > 0;
}

function productSatisfiesRule(product, rule) {
  const tags = (product?.tags || []).map((tag) => String(tag).toLowerCase());
  if (rule === "vegan") return tags.includes("vegan");
  if (rule === "veg") {
    return (tags.includes("veg") || tags.includes("vegan")) && !tags.includes("non-veg") && !tags.includes("egg");
  }
  if (rule === "non-veg") return tags.includes("non-veg") || tags.includes("egg");
  if (rule === "no-onion-garlic") return tags.includes("no-onion-garlic") || tags.includes("jain");
  return tags.includes(String(rule).toLowerCase());
}

export function participantProductCompatible(product, participant) {
  const text = [product.name, ...(product.tags || [])].join(" ").toLowerCase();
  if ((participant.allergies || []).some((allergy) => text.includes(String(allergy).toLowerCase()))) return false;
  if (participant.dietMode === "veg" && !productSatisfiesRule(product, "veg")) return false;
  if (participant.dietMode === "non_veg" && !productSatisfiesRule(product, "non-veg")) return false;
  for (const rule of participant.dietaryRules || []) {
    if (!productSatisfiesRule(product, rule)) return false;
  }
  return true;
}

function pickAffordableDefaultItem(items, budgetPerPerson) {
  return [...(items || [])]
    .filter(
      (item) =>
        !isAccompanimentOnly(item, { intentTags: [] }) &&
        Number(item.price || 0) <= budgetPerPerson
    )
    .sort((a, b) => Number(a.price || 0) - Number(b.price || 0))[0] || null;
}

function assertPlanBudget(assignments, estimatedTotal, budgetPerPerson, totalBudget, label = "Plan") {
  for (const assignment of assignments || []) {
    const price = assignment.item
      ? Number(assignment.item.price || 0)
      : assignment.product
        ? Number(assignment.product.price || 0)
        : 0;
    if (price > budgetPerPerson) {
      const error = new Error(`${label} exceeds the per-person budget for ${assignment.participantId}`);
      error.status = 409;
      throw error;
    }
  }
  if (Number(estimatedTotal || 0) > Number(totalBudget || 0)) {
    const error = new Error(`${label} exceeds the group budget ceiling`);
    error.status = 409;
    throw error;
  }
}

function findCompatibleFallback(items, participant, budgetPerPerson) {
  return items.find(
    (item) => Number(item.price || 0) <= budgetPerPerson && participantItemCompatible(item, participant)
  );
}

function groupFoodAssignments(assignments) {
  const grouped = new Map();
  for (const assignment of assignments) {
    if (!assignment.item || !assignment.restaurantId) continue;
    const key = `${assignment.restaurantId}:${assignment.item.itemId}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.quantity += 1;
    } else {
      grouped.set(key, {
        ...assignment.item,
        quantity: 1,
        sourceType: "food",
        restaurantId: assignment.restaurantId,
        restaurantName: assignment.restaurantName
      });
    }
  }
  return [...grouped.values()];
}

function groupInstamartAssignments(assignments) {
  const grouped = new Map();
  for (const assignment of assignments) {
    if (!assignment.product) continue;
    const existing = grouped.get(assignment.product.productId);
    if (existing) {
      existing.quantity += 1;
    } else {
      grouped.set(assignment.product.productId, {
        ...assignment.product,
        quantity: 1,
        sourceType: "instamart",
        separateFulfilment: true
      });
    }
  }
  return [...grouped.values()];
}

function uniqueFoodSources(items) {
  return [...new Map(items.map((item) => [item.restaurantId, {
    restaurantId: item.restaurantId,
    restaurantName: item.restaurantName
  }])).values()];
}

export async function buildConfirmedCart({ recommendation, optionId, addOnProductIds = [], swiggy, confirmed }) {
  if (!confirmed) {
    const error = new Error("Explicit confirmation is required before cart build");
    error.status = 409;
    throw error;
  }
  const option = recommendation.options.find((candidate) => candidate.optionId === optionId) || recommendation.options[0];
  if (!option) {
    const error = new Error("No recommendation option available");
    error.status = 404;
    throw error;
  }
  const foodGroups = new Map();
  for (const item of option.items || []) {
    const restaurantId = item.restaurantId || option.restaurantId;
    const restaurantName = item.restaurantName || option.restaurantName;
    if (!foodGroups.has(restaurantId)) foodGroups.set(restaurantId, { restaurantId, restaurantName, items: [] });
    foodGroups.get(restaurantId).items.push({ itemId: item.itemId, quantity: item.quantity });
  }
  const foodCarts = [];
  for (const group of foodGroups.values()) {
    const built = await swiggy.buildFoodCart({
      restaurantId: group.restaurantId,
      addressId: recommendation.address?.id,
      items: group.items
    });
    foodCarts.push({
      ...built,
      restaurantId: group.restaurantId,
      restaurant: built.restaurant || group.restaurantName,
      fulfilment: "Swiggy Food"
    });
  }
  const cart = foodCarts[0] || { restaurant: null, items: [], total: 0 };
  const requestedAddOns = new Set(normalizeList(addOnProductIds));
  const plannedInstamartItems = option.instamartItems || [];
  const optionalInstamartItems = [
    ...(option.groupAddOns || []),
    ...(recommendation.addOns || [])
  ].filter((item) => requestedAddOns.has(item.productId));
  const instamartItems = [...plannedInstamartItems, ...optionalInstamartItems].filter(
    (item, index, all) => all.findIndex((candidate) => candidate.productId === item.productId) === index
  );
  const foodTotal = foodCarts.reduce((sum, foodCart) => sum + Number(foodCart.total || 0), 0);
  return {
    ...cart,
    total: foodTotal,
    // `foodCart` is a single-restaurant convenience view (first restaurant
    // only) for callers that don't handle split orders - its total must be
    // that restaurant's own total, not the grand total across `foodCarts`,
    // or it reads as inconsistent with the items list right next to it.
    // Callers that need the full picture (e.g. a split order covering
    // multiple teammates' requests across restaurants) should render
    // `foodCarts` instead.
    foodCart: {
      restaurant: cart.restaurant,
      items: cart.items,
      total: cart.total,
      fulfilment: "Swiggy Food"
    },
    foodCarts,
    splitOrder: foodCarts.length > 1,
    instamartCartPreview: {
      items: instamartItems,
      total: instamartItems.reduce((sum, item) => sum + item.price * Number(item.quantity || 1), 0),
      fulfilment: "Instamart",
      separateFulfilment: true,
      mutationApplied: false,
      note: instamartItems.length
        ? "Selected add-ons are prepared as a separate Instamart cart preview."
        : "No Instamart add-ons selected."
    },
    recommendationId: recommendation.recommendationId,
    explicitConfirmationCaptured: true,
    checkoutBlocked: true,
    checkoutNote: "Order placement remains disabled until a separate confirmed checkout path is added."
  };
}

function mergeRules(...groups) {
  return [...new Set(groups.flatMap(normalizeList))];
}

function pickAddress(addresses, label, addressId) {
  if (!addresses?.length) throw new Error("No saved Swiggy address is available");
  if (addressId) return addresses.find((address) => address.id === addressId) || addresses[0];
  if (!label) return addresses[0];
  return addresses.find((address) => address.label?.toLowerCase() === String(label).toLowerCase()) || addresses[0];
}

async function summarizeShortlist(ai, payload) {
  const result = await ai.summarizeRecommendation(payload);
  const top = payload.options[0];
  if (!top) return result;
  if (mentionsTopBeforeAlternatives(result.text, payload.options)) return result;
  return {
    text: deterministicSummary(payload.mode, payload.options),
    trace: {
      ...result.trace,
      status: "overridden",
      note: "AI response did not lead with the top-ranked restaurant, so Moodish used a deterministic summary to avoid contradicting the shortlist.",
      responseText: result.text
    }
  };
}

function mentionsTopBeforeAlternatives(text = "", options = []) {
  const topName = options[0]?.restaurantName?.toLowerCase();
  if (!topName) return true;
  const normalized = text.toLowerCase();
  const topIndex = normalized.indexOf(topName);
  if (topIndex === -1) return false;
  if (topIndex > 20) return false;
  return options.slice(1).every((option) => {
    const index = normalized.indexOf(option.restaurantName.toLowerCase());
    return index === -1 || index > topIndex;
  });
}

function deterministicSummary(mode, options) {
  const top = options[0];
  const runnerUps = options.slice(1, 3).map((option) => option.restaurantName);
  const alternatives = runnerUps.length ? ` Alternatives: ${runnerUps.join(" and ")}.` : "";
  const label = mode === "office" ? "team lunch" : "mood meal";
  return `${top.restaurantName} is the best ${label} fit: ${top.items.map((item) => item.name).join(", ")} for ₹${top.estimatedTotal}.${alternatives}`;
}

function formatPlanSummary(value = "") {
  return String(value)
    .replace(/\s+Alternatives:/g, "\nAlternatives:")
    .replace(/\s+No exact/g, "\nNo exact")
    .trim();
}

async function candidatePool({ swiggy, addressId, matches, minOptions, allowBroadFallback = true }) {
  if ((matches || []).length >= minOptions) return matches;
  if (!allowBroadFallback) return matches || [];
  const all = await swiggy.searchRestaurants({ addressId, query: "" });
  const seen = new Set();
  return [...(matches || []), ...all].filter((restaurant) => {
    if (seen.has(restaurant.id)) return false;
    seen.add(restaurant.id);
    return true;
  });
}

function rankRestaurants(restaurants, context) {
  return restaurants
    .filter((restaurant) => restaurant.availabilityStatus === "OPEN")
    .filter((restaurant) => hasCompatibleItem(restaurant.items || [], context))
    .filter((restaurant) => hasDietCoverage(restaurant.items || [], context))
    .map((restaurant) => {
      const result = scoreRestaurant(restaurant, context);
      return { ...restaurant, score: result.score, adjustments: result.adjustments };
    })
    .sort((a, b) => b.score - a.score);
}

function scoreRestaurant(restaurant, context) {
  const adjustments = [];
  let score = restaurant.rating * 10 - restaurant.distanceKm * 1.5;
  adjustments.push({ reason: "rating-and-distance", value: Number(score.toFixed(2)) });
  const matchType = context.matchTypes?.get(restaurant.id);
  if (matchType === "exact") {
    score += 100;
    adjustments.push({ reason: "exact-dish-match", value: 100 });
  } else if (matchType === "alternative") {
    score += 45;
    adjustments.push({ reason: "similar-dish-alternative", value: 45 });
  }
  const restaurantText = [restaurant.name, restaurant.cuisine, ...restaurant.tags].join(" ").toLowerCase();
  const itemText = restaurant.items?.flatMap((item) => [item.name, ...item.tags]).join(" ").toLowerCase() || "";
  const intentMatches = (context.intentTags || []).filter((tag) => restaurantText.includes(tag));
  const itemMatches = (context.intentTags || []).filter((tag) => itemText.includes(tag));
  const hasExplicitIntent = intentMatches.length > 0 || itemMatches.length > 0;
  score += intentMatches.length * 12;
  score += itemMatches.length * 7;
  if (intentMatches.length || itemMatches.length) {
    adjustments.push({ reason: "craving-relevance", value: intentMatches.length * 12 + itemMatches.length * 7 });
  }
  for (const rule of context.dietaryRules) {
    if (restaurant.tags.includes(rule)) score += hasExplicitIntent ? 2 : 4;
    if (rule === "veg" && restaurant.tags.includes("non-veg") && !hasExplicitIntent) score -= 12;
  }
  const discoveryAdjustment = scoreDiscoveryPreference(restaurant, context);
  score += discoveryAdjustment;
  if (discoveryAdjustment) adjustments.push({ reason: `discovery-${context.discoveryMode}`, value: discoveryAdjustment });
  if (context.preferredRestaurantId && restaurant.id === context.preferredRestaurantId) {
    score += 25;
    adjustments.push({ reason: "preserve-active-plan-restaurant", value: 25 });
  }
  const moodText = String(context.moodText || "").toLowerCase();
  const wantsGourmet = /\bgourmet\b/.test(moodText) && !/\b(?:not|no|less|anything but)\s+gourmet\b/.test(moodText);
  if (wantsGourmet) {
    const gourmetAdjustment =
      (restaurant.tags.includes("novel") ? 14 : 0) +
      (Number(restaurant.priceBand || 0) >= 340 ? 8 : 0) +
      (restaurant.rating >= 4.5 ? 4 : 0);
    score += gourmetAdjustment;
    if (gourmetAdjustment) adjustments.push({ reason: "mood-gourmet", value: gourmetAdjustment });
  }
  if (/\b(cheap|budget|value|affordable)\b/.test(moodText)) {
    const priceBand = Number(restaurant.priceBand || 0);
    const budgetAdjustment = priceBand <= 220 ? 24 : priceBand <= 280 ? 10 : priceBand >= 340 ? -12 : 0;
    score += budgetAdjustment;
    if (budgetAdjustment) adjustments.push({ reason: "mood-budget-value", value: budgetAdjustment });
  }
  if (context.headcount > 1 && restaurant.tags.includes("office-friendly")) score += 8;
  return { score: Number(score.toFixed(2)), adjustments };
}

async function optionFromRestaurant(restaurant, swiggy, budget, headcount, context = {}) {
  const menu = await swiggy.getRestaurantMenu({ restaurantId: restaurant.id, addressId: context.addressId });
  const compatibleItems = filterCompatibleItems(menu.items, context).filter(
    (item) => item.price <= Math.max(budget, budget / Math.max(headcount, 1))
  );
  const chosen = pickItems(compatibleItems, budget, headcount, context);
  const total = chosen.reduce((sum, item) => sum + item.price * item.quantity, 0);
  return {
    optionId: `${restaurant.id}_${chosen.map((item) => item.itemId).join("_")}`,
    restaurantId: restaurant.id,
    restaurantName: restaurant.name,
    cuisine: restaurant.cuisine,
    rating: restaurant.rating,
    distanceKm: restaurant.distanceKm,
    score: restaurant.score,
    matchType: context.matchType || "broad",
    dataSource: swiggy.mode,
    items: chosen,
    estimatedTotal: total,
    reasons: buildReasons(restaurant, chosen, budget, headcount),
    tradeoffs: total > budget ? ["Slightly above requested budget"] : ["Within requested budget"]
  };
}

function pickItems(items, budget, headcount, context = {}) {
  if (!items.length) {
    const error = new Error("No menu items match the requested dietary rules");
    error.status = 422;
    throw error;
  }
  const sorted = [...items].sort((a, b) => scoreItem(b, context) - scoreItem(a, context) || b.price - a.price);
  const perPersonBudget = headcount > 1 ? budget / headcount : budget;
  if (headcount > 1 && context.requiresVegOption && context.requiresNonVegOption) {
    const vegItems = sorted.filter((item) => !item.tags.includes("non-veg") && !item.tags.includes("egg"));
    const nonVegItems = sorted.filter((item) => item.tags.includes("non-veg"));
    const vegMain = vegItems.find((item) => item.price <= perPersonBudget);
    const nonVegMain = nonVegItems.find((item) => item.price <= perPersonBudget);
    if (vegMain && nonVegMain) {
      const vegQuantity = Math.max(1, Math.min(headcount - 1, Number(context.vegCount || 1)));
      const nonVegQuantity = headcount - vegQuantity;
      return [
        { ...vegMain, quantity: vegQuantity },
        { ...nonVegMain, quantity: nonVegQuantity }
      ];
    }
  }
  const mainCandidates = sorted.filter((item) => !isAccompanimentOnly(item, context));
  const main =
    mainCandidates.find((item) => item.price <= perPersonBudget) ||
    [...mainCandidates].sort((a, b) => a.price - b.price)[0] ||
    sorted.find((item) => item.price <= perPersonBudget) ||
    [...sorted].sort((a, b) => a.price - b.price)[0];
  const quantity = Math.max(1, headcount);
  const remaining = perPersonBudget - main.price;
  const requestedAddOnTags = {
    beverage: ["beverage", "drink", "coffee", "juice"],
    dessert: ["dessert", "sweet"],
    side: ["side", "starter", "fries", "bread"],
    complete_meal: ["side", "beverage", "bread", "fries", "dessert"]
  }[context.requestedAddOnKind];
  if (requestedAddOnTags) {
    const requestedAddOn = sorted.find(
      (item) =>
        item.itemId !== main.itemId &&
        item.price <= remaining &&
        item.tags.some((tag) => requestedAddOnTags.includes(tag)) &&
        matchesAddOnPreferences(item, context.addOnPreferences)
    );
    return [{ ...main, quantity }, ...(requestedAddOn ? [{ ...requestedAddOn, quantity }] : [])];
  }
  const side = sorted.find(
    (item) =>
      item.itemId !== main.itemId &&
      item.price <= remaining &&
      item.tags.some((tag) => ["side", "beverage", "bread", "fries", "dessert"].includes(tag))
  );
  return [{ ...main, quantity }, ...(side ? [{ ...side, quantity }] : [])];
}

function hasDietCoverage(items, context = {}) {
  if (!context.requiresVegOption && !context.requiresNonVegOption) return true;
  const compatible = filterCompatibleItems(items, context);
  const hasVeg = compatible.some((item) => !item.tags.includes("non-veg") && !item.tags.includes("egg"));
  const hasNonVeg = compatible.some((item) => item.tags.includes("non-veg"));
  if (context.requiresVegOption && !hasVeg) return false;
  if (context.requiresNonVegOption && !hasNonVeg) return false;
  return true;
}

function hasCompatibleItem(items, context = {}) {
  return filterCompatibleItems(items, context).some((item) => {
    const withinBudget = item.price <= Math.max(context.budget, context.budget / Math.max(context.headcount || 1, 1));
    return withinBudget && !isAccompanimentOnly(item, context);
  });
}

function isAccompanimentOnly(item, context = {}) {
  const accompanimentTags = ["beverage", "drink", "coffee", "juice", "side", "bread", "fries", "cooling"];
  const isAccompaniment = item.tags?.some((tag) => accompanimentTags.includes(tag));
  if (!isAccompaniment) return false;
  const itemText = [item.name, ...(item.tags || [])].join(" ").toLowerCase();
  const accompanimentIntentTags = ["beverage", "drink", "coffee", "juice", "side", "bread", "fries", "cooling", "cola", "soda"];
  const explicitlyRequested = (context.intentTags || []).some(
    (tag) => accompanimentIntentTags.includes(tag) && itemText.includes(tag)
  );
  return !explicitlyRequested;
}

function filterCompatibleItems(items, context = {}) {
  const rules = new Set(context.dietaryRules || []);
  const allergies = new Set(context.allergies || []);
  return items.filter((item) => {
    const itemText = [item.name, ...(item.tags || [])].join(" ").toLowerCase();
    if ([...allergies].some((allergy) => itemText.includes(allergy.toLowerCase()))) return false;
    if (context.dietMode === "veg" && (item.tags.includes("non-veg") || item.tags.includes("egg"))) return false;
    if (context.dietMode === "non_veg" && !item.tags.includes("non-veg")) return false;
    if (rules.has("vegan") && !item.tags.includes("vegan")) return false;
    if (rules.has("veg") && (item.tags.includes("non-veg") || item.tags.includes("egg"))) return false;
    if (rules.has("jain") && !item.tags.includes("jain")) return false;
    if (rules.has("no-onion-garlic") && !item.tags.includes("no-onion-garlic")) return false;
    if (rules.has("high-protein") && !item.tags.includes("high-protein")) return false;
    if (rules.has("low-carb") && !item.tags.includes("low-carb")) return false;
    return true;
  });
}

async function discoverPersonalCandidates({ swiggy, addressId, intent, dietMode }) {
  const vegFilter = dietMode === "veg" ? 1 : 0;
  const matchTypes = new Map();
  const fallbackQueries = [];
  const exactItems = await swiggy.searchMenu({ addressId, query: intent.exactQuery, vegFilter });
  const literalMatches = intent.primaryDish ? (exactItems || []).filter((entry) => itemMatchesDish(entry, intent.primaryDish)) : [];
  let exactMatch = literalMatches.length > 0;
  let items = exactMatch ? literalMatches : exactItems || [];
  for (const entry of items) matchTypes.set(entry.restaurant.id, exactMatch ? "exact" : "broad");

  if (intent.hasExplicitDish && !exactMatch) {
    items = [];
    for (const query of intent.alternativeQueries) {
      fallbackQueries.push(query);
      const alternatives = await swiggy.searchMenu({ addressId, query, vegFilter });
      for (const entry of alternatives || []) {
        items.push(entry);
        if (!matchTypes.has(entry.restaurant.id)) matchTypes.set(entry.restaurant.id, "alternative");
      }
      if (uniqueRestaurants(items).length >= 3) break;
    }
  }

  let restaurants = uniqueRestaurants(items);
  let searchedRestaurants = restaurants.map((restaurant) => restaurant.name);
  if (!intent.hasExplicitDish) {
    const matches = await swiggy.searchRestaurants({ addressId, query: intent.raw || intent.exactQuery });
    searchedRestaurants = matches.map((restaurant) => restaurant.name);
    restaurants = await candidatePool({ swiggy, addressId, matches, minOptions: 6, allowBroadFallback: true });
  }
  return { restaurants, searchedRestaurants, matchTypes, exactMatch, fallbackQueries };
}

function uniqueRestaurants(items = []) {
  const seen = new Set();
  return items
    .map((entry) => entry.restaurant)
    .filter((restaurant) => {
      if (!restaurant || seen.has(restaurant.id)) return false;
      seen.add(restaurant.id);
      return true;
    });
}

function itemMatchesDish(entry, dish) {
  if (!dish) return false;
  const normalizedDish = dish.toLowerCase().replaceAll("-", " ");
  return [entry.name, ...(entry.tags || [])]
    .join(" ")
    .toLowerCase()
    .replaceAll("-", " ")
    .includes(normalizedDish);
}

function resolveRequestRules(request, tasteProfile) {
  if (Object.prototype.hasOwnProperty.call(request, "dietaryRules")) return normalizeRules(request.dietaryRules);
  return normalizeRules(tasteProfile.dietaryRules);
}

function normalizeRules(value) {
  return normalizeList(value).filter((rule) => rule.toLowerCase() !== "none");
}

function validateDietConstraints(dietMode, dietaryRules) {
  if (dietMode === "non_veg" && (dietaryRules.includes("vegan") || dietaryRules.includes("veg"))) {
    const error = new Error("Non-veg mode conflicts with veg or vegan dietary rules");
    error.status = 422;
    throw error;
  }
}

function scoreDiscoveryPreference(restaurant, context) {
  const liked = context.likedCuisines.includes(restaurant.cuisine);
  const recent = context.avoidCuisines.includes(restaurant.cuisine);
  if (context.discoveryMode === "comfort") return liked || recent || restaurant.tags.includes("familiar") ? 4 : 0;
  if (context.discoveryMode === "explore") {
    if (recent) return -4;
    if (restaurant.tags.includes("novel") || !liked) return 4;
  }
  return liked ? 1 : 0;
}

async function complementaryProducts(
  swiggy,
  addressId,
  intent,
  remainingBudget,
  requestedAddOnKind = "none",
  addOnPreferences = []
) {
  if (remainingBudget <= 0) return [];
  const query = pairingQuery(intent, requestedAddOnKind, addOnPreferences);
  const products = await swiggy.searchProducts({ addressId, query });
  return (products || [])
    .filter((product) => matchesAddOnPreferences(product, addOnPreferences))
    .filter((product) => product.price <= remainingBudget)
    .slice(0, 3)
    .map((product) => ({
      ...product,
      pairingReason: pairingReason(query),
      dataSource: swiggy.mode,
      separateFulfilment: true
    }));
}

function pairingQuery(intent, requestedAddOnKind = "none", addOnPreferences = []) {
  const tokens = new Set([intent.primaryDish, ...intent.tokens, ...intent.attributes].filter(Boolean));
  const cuisine = intent.cuisines.join(" ").toLowerCase();
  if (requestedAddOnKind === "beverage" && addOnPreferences.includes("sugar-free")) return "zero sugar";
  if (requestedAddOnKind === "beverage" && addOnPreferences.includes("fizzy")) return "sparkling";
  if (requestedAddOnKind === "dessert") return "dessert";
  if (requestedAddOnKind === "side") return "side";
  if ([...tokens].some((token) => ["chinese", "chowmein", "noodles", "momos"].includes(token)) || cuisine.includes("chinese")) {
    return "cold-drink";
  }
  if (tokens.has("biryani")) return "raita";
  if ([...tokens].some((token) => ["pizza", "burger"].includes(token))) return "cola";
  if (tokens.has("chaap") || tokens.has("tandoori")) return "mint";
  if ([...tokens].some((token) => ["pasta"].includes(token)) || cuisine.includes("italian")) return "italian";
  if ([...tokens].some((token) => ["fish", "tacos"].includes(token))) return "cooling";
  if (intent.attributes.includes("spicy")) return "cooling";
  if (intent.attributes.includes("healthy") || intent.attributes.includes("light")) return "fruit";
  return "beverage";
}

function pairingReason(query) {
  const reasons = {
    "cold-drink": "A chilled drink balances a salty, spicy Indo-Chinese meal",
    raita: "Cooling curd rounds out a rich biryani",
    cola: "A crisp cola is a familiar match for pizza or burgers",
    mint: "Mint and lemon cut through smoky tandoori flavours",
    italian: "Sparkling water keeps a creamy Italian meal fresh",
    cooling: "A cooling drink softens the heat",
    fruit: "Fresh fruit keeps a lighter meal complete",
    beverage: "An easy drink to complete the meal",
    "zero sugar": "A fizzy zero-sugar drink completes the meal without adding sweetness",
    sparkling: "A fizzy drink adds a crisp finish to the meal"
  };
  return reasons[query] || reasons.beverage;
}

function matchesAddOnPreferences(item, preferences = []) {
  if (!preferences.length) return true;
  const text = [item.name, ...(item.tags || [])].join(" ").toLowerCase();
  if (preferences.includes("sugar-free") && !/(sugar[\s-]?free|zero sugar|no sugar)/.test(text)) return false;
  if (preferences.includes("fizzy") && !/(fizzy|sparkling|soda|cola|carbonated)/.test(text)) return false;
  if (preferences.includes("cold") && !/(cold|chilled|cola|soda|juice|water|shake)/.test(text)) return false;
  return true;
}

async function resolveAddOnResolution({
  swiggy,
  addressId,
  option,
  intent,
  budget,
  remainingBudget,
  requestedAddOnKind,
  addOnPreferences,
  includeAddOns,
  addOnSatisfiedByRestaurant,
  addOns
}) {
  if (includeAddOns === false || requestedAddOnKind === "remove_addons") return undefined;
  const explicitRequest = isExplicitAddOnRequest(requestedAddOnKind);
  const restaurantName = option?.restaurantName || "the selected restaurant";
  if (addOnSatisfiedByRestaurant) {
    return {
      status: "restaurant_match",
      source: "food",
      message: explicitRequest
        ? `I checked ${restaurantName} first and added the matching accompaniment from the same restaurant.`
        : undefined
    };
  }
  if (addOns[0]) {
    return {
      status: "instamart_match",
      source: "instamart",
      message: explicitRequest
        ? `${restaurantName} did not have the requested match, so I selected ${addOns[0].name} from Instamart for your separate cart preview.`
        : undefined
    };
  }
  const query = pairingQuery(intent, requestedAddOnKind, addOnPreferences);
  const available = (await swiggy.searchProducts({ addressId, query }))
    .filter((product) => matchesAddOnPreferences(product, addOnPreferences))
    .sort((a, b) => Number(a.price || 0) - Number(b.price || 0));
  const candidate = available[0];
  if (candidate && Number(candidate.price) > remainingBudget) {
    const requiredBudget = Number(option?.estimatedTotal || 0) + Number(candidate.price);
    return {
      status: "budget_blocked",
      source: "instamart",
      candidate,
      requiredBudget,
      shortfall: requiredBudget - budget,
      message: explicitRequest
        ? `I checked ${restaurantName} first, then found ${candidate.name} on Instamart. It needs ₹${requiredBudget - budget} more than your ₹${budget} ceiling. Raise the cap to ₹${requiredBudget}, or keep the meal as-is.`
        : `A good accompaniment is available: ${candidate.name} from Instamart. It needs ₹${requiredBudget - budget} more than your ₹${budget} ceiling. Raise the cap to ₹${requiredBudget}, or keep the meal as-is.`
    };
  }
  return {
    status: "unavailable",
    message: explicitRequest
      ? `I checked ${restaurantName} first and then Instamart, but no matching accompaniment is currently available near this address.`
      : undefined
  };
}

function buildSearchCoverage(candidates = [], mode) {
  const distances = candidates.map((candidate) => Number(candidate.distanceKm)).filter((distance) => distance > 0);
  const maxReturnedDistanceKm = distances.length ? Math.max(...distances) : null;
  return {
    basis: "returned_candidates",
    candidateCount: candidates.length,
    maxReturnedDistanceKm,
    label:
      maxReturnedDistanceKm === null
        ? "Searching availability around your selected address"
        : mode === "fixture"
          ? `Demo availability around the fixture address · returned candidates up to ${maxReturnedDistanceKm} km away`
          : `Swiggy availability around your selected address · returned candidates up to ${maxReturnedDistanceKm} km away`,
    note: "This reports the furthest returned candidate, not an invented fixed Swiggy search radius."
  };
}

function demoDisclosure() {
  return {
    active: true,
    label: "Demo data",
    note: "Restaurant, menu, address, Instamart, and cart information is simulated in fixture mode."
  };
}

async function hydrateCandidateMenus(restaurants, swiggy, addressId) {
  return Promise.all(
    (restaurants || []).slice(0, 12).map(async (restaurant) => {
      if (restaurant.items?.length) return restaurant;
      const menu = await swiggy.getRestaurantMenu({ restaurantId: restaurant.id, addressId });
      return { ...restaurant, items: menu.items || [] };
    })
  );
}

function scoreItem(item, context) {
  const itemText = [item.name, ...item.tags].join(" ").toLowerCase();
  let score = 0;
  for (const tag of context.intentTags || []) {
    if (itemText.includes(tag)) score += 5;
  }
  for (const rule of context.dietaryRules || []) {
    if (item.tags.includes(rule)) score += 4;
    if (rule === "veg" && item.tags.includes("non-veg")) score -= 20;
    if (rule === "vegan" && !item.tags.includes("vegan")) score -= 12;
  }
  return score;
}

function buildReasons(restaurant, items, budget, headcount) {
  const reasons = [`${restaurant.cuisine} option from ${restaurant.name}`, `${restaurant.rating} rating and ${restaurant.distanceKm}km away`];
  if (restaurant.tags.includes("high-protein")) reasons.push("Matches high-protein preference");
  if (restaurant.tags.includes("office-friendly") && headcount > 1) reasons.push("Good fit for shared office lunch");
  const total = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  if (total <= budget) reasons.push("Fits the requested budget");
  return reasons;
}
