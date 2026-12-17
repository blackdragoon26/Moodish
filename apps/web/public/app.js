const $ = (selector) => document.querySelector(selector);
let authUser = null;
let conversationState = {};
let currentRecommendation = null;
let selectedOptionId = null;
let selectedAddOnIds = new Set();
let currentGroupSession = null;
let currentGroupAccessToken = null;
let currentGroupInvitePasscode = null;
let groupPollTimer = null;
let groupPollBusy = false;
let selectedGroupOptionId = null;
let selectedGroupAddOnIds = new Set();
let mealMemory = [];
let participantSession = null;
let participantSelectedOptionId = null;
let participantSubmitted = false;
let participantVoted = false;
let participantInvitePasscode = "";
let participantAccessGranted = false;
let selectedDiscoveryMode = "balanced";
let discoveryPreferenceCommitted = false;
let groupMutationSeq = 0;

function beginGroupMutation() {
  groupMutationSeq += 1;
  return groupMutationSeq;
}

function isFreshGroupSnapshot(next) {
  if (!next) return false;
  if (!currentGroupSession || currentGroupSession.sessionId !== next.sessionId) return true;
  const terminalStates = ["cart_built", "cancelled", "expired"];
  if (terminalStates.includes(currentGroupSession.state) && !terminalStates.includes(next.state)) return false;
  const currentRevision = Number(currentGroupSession.revision || 0);
  const nextRevision = Number(next.revision || 0);
  return nextRevision >= currentRevision;
}

function commitGroupMutation(next, token, { force = false } = {}) {
  if (token !== groupMutationSeq) return false;
  if (!force && !isFreshGroupSnapshot(next)) return false;
  currentGroupSession = next;
  return true;
}

function applyTheme(theme) {
  const resolved = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = resolved;
  window.localStorage.setItem("moodish-theme", resolved);
  document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
    const nextTheme = resolved === "dark" ? "light" : "dark";
    button.setAttribute("aria-label", `Switch to ${nextTheme} mode`);
    button.querySelector("[data-theme-icon]").textContent = resolved === "dark" ? "☀" : "◐";
    button.querySelector("[data-theme-label]").textContent =
      button.classList.contains("compact")
        ? resolved === "dark" ? "Light" : "Dark"
        : resolved === "dark" ? "Light mode" : "Dark mode";
  });
}

const MOOD_CLOUD_PHRASES = [
  { text: "chewy · smoky · ₹400", lang: "English" },
  { text: "rainy-day biryani", lang: "English" },
  { text: "lunch for eight", lang: "English" },
  { text: "spicy tonight", lang: "English" },
  { text: "something sweet", lang: "English" },
  { text: "गरमागरम पकौड़े का मन", lang: "Hindi" },
  { text: "মিষ্টি খাওয়ার ইচ্ছা", lang: "Bengali" },
  { text: "वडापाव हवाहवासा", lang: "Marathi" },
  { text: "కారంగా తినాలని ఉంది", lang: "Telugu" },
  { text: "சூடான தோசை வேணும்", lang: "Tamil" },
  { text: "ಬಿಸಿ ಬಿಸಿ ಇಡ್ಲಿ ಬೇಕು", lang: "Kannada" },
  { text: "ചൂടൻ അപ്പം മതി", lang: "Malayalam" },
  { text: "થોડું ગળ્યું જોઈએ", lang: "Gujarati" },
  { text: "ਅੱਜ ਛੋਲੇ ਭਟੂਰੇ ਚਾਹੀਦੇ", lang: "Punjabi" },
  { text: "ପଖାଳ ଖାଇବାକୁ ମନ", lang: "Odia" },
  { text: "মাছ খাব লাগিছে", lang: "Assamese" },
  { text: "کچھ مصالحے دار چاہیے", lang: "Urdu", rtl: true },
  { text: "मासळी करी जाय", lang: "Konkani" },
  { text: "मःम खान मन छ", lang: "Nepali" },
  { text: "लिट्टी चोखा खेबाक मोन अछि", lang: "Maithili" },
  { text: "मिठाई गरजे", lang: "Sindhi" },
  { text: "Nga kwah bam jadoh", lang: "Khasi" },
  { text: "Bai ka duh e", lang: "Mizo" }
];

function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function initMoodCloud() {
  const cards = [...document.querySelectorAll("[data-cloud-card]")];
  if (!cards.length) return;
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let queue = shuffle(MOOD_CLOUD_PHRASES);
  const nextPhrase = () => {
    if (!queue.length) queue = shuffle(MOOD_CLOUD_PHRASES);
    return queue.pop();
  };
  const applyPhrase = (card, phrase) => {
    card.classList.add("cloud-fade-out");
    window.setTimeout(() => {
      card.querySelector("[data-cloud-text]").textContent = phrase.text;
      card.querySelector("[data-cloud-lang]").textContent = phrase.lang;
      card.setAttribute("dir", phrase.rtl ? "rtl" : "ltr");
      card.classList.remove("cloud-fade-out");
    }, 450);
  };
  cards.forEach((card, index) => {
    applyPhrase(card, nextPhrase());
    if (reduceMotion) return;
    window.setInterval(() => applyPhrase(card, nextPhrase()), 2200 + index * 340);
  });
}
initMoodCloud();

function highlightRecommendedDownload() {
  const ua = navigator.userAgent || "";
  const platform = /iPhone|iPad|iPod/i.test(ua) ? "ios" : /Android/i.test(ua) ? "android" : null;
  if (!platform) return;
  const card = document.querySelector(`.app-download-card[data-platform="${platform}"]`);
  if (!card) return;
  card.classList.add("recommended");
  const badge = card.querySelector("[data-recommended-badge]");
  if (badge) badge.hidden = false;
}
highlightRecommendedDownload();

const savedTheme = window.localStorage.getItem("moodish-theme");
applyTheme(savedTheme || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
document.querySelectorAll("[data-theme-toggle]").forEach((button) => {
  button.addEventListener("click", () => {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  });
});

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Something got in the way");
  return body;
}

function formJson(form) {
  return Object.fromEntries(
    [...new FormData(form).entries()].map(([key, value]) => [key, typeof value === "string" ? value.trim() : value])
  );
}

async function boot() {
  const inviteSessionId = new URLSearchParams(window.location.search).get("group");
  const managerAccessToken = new URLSearchParams(window.location.hash.slice(1)).get("access_token");
  if (inviteSessionId && !managerAccessToken) {
    await openParticipantInvite(inviteSessionId);
    return;
  }
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const bootstrap = await api("/api/bootstrap");
      const { config, health } = bootstrap;
      configureLogin(config, health);
      if (bootstrap.user) enterProduct(bootstrap.user, bootstrap.mealMemory || []);
      else $("#loginGate").classList.remove("hidden");
      return;
    } catch (error) {
      lastError = error;
      $("#loginGate").classList.remove("hidden");
      $("#loginNote").classList.remove("hidden");
      $("#loginNote").textContent =
        attempt < 5
          ? "Moodish is waking up after a service update. Reconnecting automatically…"
          : "Moodish is taking longer to wake up. We’ll keep reconnecting. There is nothing you need to reset.";
      await wait(Math.min(5000, 500 * 2 ** attempt));
    }
  }
  console.warn("Moodish startup is still reconnecting", lastError);
  window.setTimeout(boot, 5000);
}

function configureLogin(config, health) {
  $("#dataModeBadge").textContent = health.swiggyMode === "fixture" ? "Demo data" : "Live Swiggy";
  $("#dataModeBadge").classList.toggle("live", health.swiggyMode !== "fixture");
  $("#demoLogin").classList.toggle("hidden", !config.demo);
  if (!config.google) {
    $("#googleLogin").classList.add("unavailable");
    $("#googleLogin").title = "Add Google OAuth credentials to enable";
    $("#googleLogin").href = "#";
    $("#googleLogin").onclick = (event) => {
      event.preventDefault();
      $("#loginNote").classList.remove("hidden");
      $("#loginNote").textContent = "Google login is ready in code; install GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the Myprod runtime env file to switch it on.";
    };
    $("#loginNote").classList.remove("hidden");
    $("#loginNote").textContent = "Google needs OAuth credentials; Swiggy uses approved MCP access. Demo access is available for review.";
  }
  if (!config.swiggy) {
    $("#swiggyLogin").classList.add("unavailable");
    $("#swiggyLogin").href = config.swiggyAccessUrl || "https://mcp.swiggy.com/builders/access/";
    $("#swiggyLogin").target = "_blank";
    $("#swiggyLogin").rel = "noreferrer";
    $("#swiggyLogin").innerHTML = '<span class="provider-mark">S</span> Swiggy access pending';
    $("#swiggyLogin").title = "This deployed OAuth client must be whitelisted by Swiggy before sign-in can work";
  }
}

function enterProduct(user, history = []) {
  authUser = user;
  mealMemory = history;
  $("#loginGate").classList.add("hidden");
  $("#participantGate").classList.add("hidden");
  $("#product").classList.remove("hidden");
  $("#userName").textContent = user.name;
  $("#userInitial").textContent = user.name.charAt(0).toUpperCase();
  $("#creatorId").value = user.id;
  renderMealMemory();
  renderRailNudge();
  if (mealMemory[0]) {
    const previous = mealMemory[0];
    appendMessage(
      "assistant",
      `I remember your last confirmed plan: ${previous.items?.map((item) => item.name).join(", ") || previous.restaurantName}${
        previous.addOns?.length ? ` with ${previous.addOns.map((item) => item.name).join(", ")} from Instamart` : ""
      }. I’ll use that only as a light preference signal. Today’s craving still comes first.`
    );
  }
}

$("#demoLogin").addEventListener("click", async () => {
  await api("/api/auth/demo", { method: "POST", body: "{}" });
  const bootstrap = await api("/api/bootstrap");
  enterProduct(bootstrap.user, bootstrap.mealMemory || []);
});

$("#logout").addEventListener("click", async () => {
  await api("/api/auth/logout", { method: "POST", body: "{}" });
  window.location.reload();
});

document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => {
    showProductView(button.dataset.view);
  });
});

function showProductView(view) {
  const docsButton = $(".top-nav-link");
  document.querySelectorAll(".rail-link").forEach((item) => item.classList.toggle("active", item.dataset.view === view));
  $(".app-shell").classList.toggle("docs-active", view === "docs");
  docsButton.dataset.view = view === "docs" ? "solo" : "docs";
  docsButton.textContent = view === "docs" ? "Back to planner" : "Docs";
  $("#soloView").classList.toggle("hidden", view !== "solo");
  $("#groupView").classList.toggle("hidden", view !== "group");
  $("#docsView").classList.toggle("hidden", view !== "docs");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

$("#chatComposer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#chatInput");
  const message = input.value.trim();
  if (!message) return;
  input.value = "";
  appendMessage("user", message);
  setChatBusy(true);
  try {
    const result = await api("/api/planner/chat", {
      method: "POST",
      body: JSON.stringify({ message, state: conversationState })
    });
    conversationState = result.state;
    appendMessage("assistant", result.reply);
    updateMealDial();
    renderQuickReplies(result.quickReplies || []);
    if (result.recommendation) renderRecommendation(result.recommendation);
  } catch (error) {
    appendMessage("assistant", `I couldn’t finish that plan: ${error.message}`, true);
  } finally {
    setChatBusy(false);
  }
});

function appendMessage(role, text, isError = false) {
  const article = document.createElement("article");
  article.className = `message ${role}${isError ? " error" : ""}`;
  article.innerHTML =
    role === "assistant"
      ? `<div class="avatar"><img src="/assets/moodish-logo.png" alt="" /></div><div class="bubble">${formatChatText(text)}</div>`
      : `<div class="bubble">${formatChatText(text)}</div>`;
  $("#chatThread").appendChild(article);
  article.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function formatChatText(text) {
  return String(text)
    .split(/\n{2,}/)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll("\n", "<br>")}</p>`)
    .join("");
}

function setChatBusy(busy) {
  $("#sendChat").disabled = busy;
  $("#chatInput").disabled = busy;
  if (busy) {
    const thinking = document.createElement("article");
    thinking.id = "thinking";
    thinking.className = "message assistant";
    thinking.innerHTML = `<div class="avatar"><img src="/assets/moodish-logo.png" alt="" /></div><div class="bubble typing"><i></i><i></i><i></i></div>`;
    $("#chatThread").appendChild(thinking);
  } else {
    $("#thinking")?.remove();
    $("#chatInput").focus();
  }
}

function renderQuickReplies(replies) {
  const visibleReplies = conversationState.budgetExplicit
    ? replies
    : replies.filter((reply) => !/^Under ₹\d+/i.test(reply));
  $("#quickReplies").innerHTML = visibleReplies
    .map((reply) => `<button type="button">${escapeHtml(reply)}</button>`)
    .join("");
}

$("#quickReplies").addEventListener("click", (event) => {
  if (event.target.tagName !== "BUTTON") return;
  $("#chatInput").value = event.target.dataset.prompt || event.target.textContent;
  $("#chatComposer").requestSubmit();
});

$("#discoveryChoices").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-discovery]");
  if (!button) return;
  selectedDiscoveryMode = button.dataset.discovery;
  conversationState = { ...conversationState, discoveryMode: selectedDiscoveryMode };
  $("#discoveryChoices").querySelectorAll("button").forEach((item) => {
    const selected = item === button;
    item.classList.toggle("selected", selected);
    item.setAttribute("aria-pressed", String(selected));
  });
});

$("#mealBudgetRange").addEventListener("input", (event) => {
  $("#mealBudgetOutput").textContent = `₹${Number(event.target.value).toLocaleString("en-IN")}`;
  updateMealDialAction();
});

$("#applyMealDial").addEventListener("click", () => {
  const discoveryVisible = !$("#discoveryDial").classList.contains("hidden");
  const budgetVisible = !$("#budgetDial").classList.contains("hidden");
  if (discoveryVisible) {
    discoveryPreferenceCommitted = true;
    conversationState = { ...conversationState, discoveryMode: selectedDiscoveryMode };
  }
  const input = $("#chatInput");
  if (budgetVisible) {
    input.value = [input.value.trim(), `under ₹${$("#mealBudgetRange").value}`].filter(Boolean).join(", ");
    $("#chatComposer").requestSubmit();
  } else {
    updateMealDial();
    input.focus();
  }
});

function updateMealDial() {
  const moodResolved = Boolean(conversationState.mood);
  const budgetResolved = Boolean(conversationState.budgetExplicit);
  const showDiscovery = !moodResolved && !discoveryPreferenceCommitted;
  const showBudget = !budgetResolved;
  $("#discoveryDial").classList.toggle("hidden", !showDiscovery);
  $("#budgetDial").classList.toggle("hidden", !showBudget);
  $("#mealDial").classList.toggle("hidden", !showDiscovery && !showBudget);
  $("#mealDial").classList.toggle("only-budget", !showDiscovery && showBudget);
  $("#mealDial").classList.toggle("only-discovery", showDiscovery && !showBudget);
  $("#composerHint").textContent =
    showDiscovery && showBudget
      ? "Choose once, or include these details in your message."
      : showBudget
        ? "Your mood is clear. Set a maximum spend here or include it in your message."
        : showDiscovery
          ? "Choose how adventurous this meal should be, then tell me the craving."
          : "Mood and budget are set. Tell me any change in plain language.";
  updateMealDialAction();
}

function updateMealDialAction() {
  const discoveryVisible = !$("#discoveryDial").classList.contains("hidden");
  const budgetVisible = !$("#budgetDial").classList.contains("hidden");
  $("#applyMealDial").textContent =
    discoveryVisible && budgetVisible
      ? "Use these preferences →"
      : budgetVisible
        ? `Use ₹${Number($("#mealBudgetRange").value).toLocaleString("en-IN")} budget →`
        : "Use this preference →";
}

const SpeechRecognitionApi = window.SpeechRecognition || window.webkitSpeechRecognition;
if (SpeechRecognitionApi) {
  const voiceButton = $("#voiceInput");
  const recognition = new SpeechRecognitionApi();
  recognition.lang = navigator.language || "en-IN";
  recognition.interimResults = true;
  recognition.continuous = false;
  voiceButton.classList.remove("hidden");
  voiceButton.addEventListener("click", () => {
    if (voiceButton.classList.contains("listening")) recognition.stop();
    else recognition.start();
  });
  recognition.onstart = () => {
    voiceButton.classList.add("listening");
    voiceButton.setAttribute("aria-label", "Stop listening");
    voiceButton.setAttribute("title", "Stop listening");
    $("#composerHint").textContent = "Listening… say the dish, mood, budget, or the change you want.";
  };
  recognition.onresult = (event) => {
    const transcript = [...event.results].map((result) => result[0]?.transcript || "").join(" ").trim();
    if (transcript) $("#chatInput").value = transcript;
  };
  recognition.onerror = (event) => {
    $("#composerHint").textContent =
      event.error === "not-allowed"
        ? "Microphone access was blocked. You can still type your craving."
        : "I missed that bite. Try the microphone again or type it.";
  };
  recognition.onend = () => {
    voiceButton.classList.remove("listening");
    voiceButton.setAttribute("aria-label", "Speak your craving");
    voiceButton.setAttribute("title", "Speak your craving");
    if (!$("#composerHint").textContent.includes("blocked") && !$("#composerHint").textContent.includes("missed")) {
      $("#composerHint").textContent = "Voice captured. Edit it if needed, then send.";
    }
    $("#chatInput").focus();
  };
}

function renderRecommendation(run) {
  currentRecommendation = run;
  selectedOptionId = run.options[0]?.optionId || null;
  selectedAddOnIds =
    run.request?.includeInstamartAddOns !== false && run.addOns?.[0] ? new Set([run.addOns[0].productId]) : new Set();
  $("#recommendationDeck").classList.remove("hidden");
  $("#summary").textContent = run.summary;
  const coverage = run.transparency?.searchCoverage;
  $("#searchCoverage").textContent = coverage?.label || "Searching availability around your selected address";
  $("#searchCoverage").title = coverage?.note || "";
  $("#traceOutput").textContent = JSON.stringify(run.transparency || {}, null, 2);
  $("#confirmCart").disabled = !selectedOptionId;
  $("#options").innerHTML = run.options.map((option, index) => optionCard(option, index, selectedOptionId)).join("");
  $("#options").querySelectorAll(".option-card").forEach((card) => {
    card.addEventListener("click", () => {
      selectedOptionId = card.dataset.option;
      renderRecommendationSelection();
    });
  });
  renderPairings(run.addOns || []);
  renderCartReview();
  $("#recommendationDeck").scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderRecommendationSelection() {
  $("#options").querySelectorAll(".option-card").forEach((card) => {
    const selected = card.dataset.option === selectedOptionId;
    card.classList.toggle("selected", selected);
    card.querySelector(".select-pill").textContent = selected ? "Chosen" : "Choose";
  });
  renderCartReview();
}

function optionCard(option, index, selectedId) {
  const coverage = option.coverage;
  const metadata = [
    `₹${option.estimatedTotal}`,
    option.rating ? `${option.rating} ★` : null,
    option.distanceKm ? `${option.distanceKm} km` : null,
    coverage
      ? coverage.headline ||
        (coverage.compromiseCount
          ? `${coverage.compromiseCount} need review`
          : `${coverage.satisfiedCount}/${coverage.totalParticipants} covered`)
      : option.matchType
      ? option.matchType === "exact"
        ? "Exact match"
        : option.matchType === "alternative"
          ? "Relevant alternative"
          : option.matchType === "full_coverage"
            ? "Full coverage · one restaurant"
            : option.matchType === "full_coverage_split"
              ? "Full coverage · split fulfilment"
              : option.matchType === "compromise"
                ? "Compromise disclosed"
                : "Strong match"
      : null
  ].filter(Boolean);
  const sourceLine = coverage
    ? `<div class="fulfilment-line">
        ${(option.foodSources || []).map((source) => `<span>Food · ${escapeHtml(source.restaurantName)}</span>`).join("")}
        ${option.instamartItems?.length ? `<span>Instamart · ${escapeHtml(option.instamartItems.map((item) => `${item.quantity}× ${item.name}`).join(", "))}</span>` : ""}
      </div>`
    : "";
  const coveragePanel = coverage?.participants?.length
    ? `<div class="coverage-panel">
        <div class="coverage-title"><strong>Who gets what</strong><span>${coverage.satisfiedCount}/${coverage.totalParticipants} matched</span></div>
        ${coverage.participants
          .map(
            (person) => `<div class="coverage-person ${person.status}">
              <div><strong>${escapeHtml(person.participantId)}</strong><small>Asked for ${escapeHtml(person.request)}</small></div>
              <div><span>${escapeHtml(person.statusLabel || coverageStatusLabel(person.status))}</span><small>${escapeHtml(person.matchedItem || "No safe match")}</small></div>
              <p>${escapeHtml(person.note)}</p>
            </div>`
          )
          .join("")}
      </div>`
    : "";
  return `<article class="option-card ${option.optionId === selectedId ? "selected" : ""}" data-option="${option.optionId}">
    <div class="option-rank">0${index + 1}</div>
    <div class="option-content">
      <div class="option-head"><div><p>${escapeHtml(option.cuisine)}</p><h4>${escapeHtml(option.restaurantName)}</h4></div><span class="select-pill">${option.optionId === selectedId ? "Chosen" : "Choose"}</span></div>
      <p class="dish-line">${option.items.map((item) => `${item.quantity}× ${escapeHtml(item.name)}`).join(" + ")}</p>
      ${sourceLine}
      <div class="meta">${metadata.map((item) => `<span>${item}</span>`).join("")}</div>
      ${option.reasons?.length ? `<p class="reason">${escapeHtml(option.reasons.slice(0, 2).join(" · "))}</p>` : ""}
      ${coveragePanel}
    </div>
  </article>`;
}

function renderPairings(items) {
  $("#pairings").classList.toggle("hidden", !items.length);
  $("#pairings").innerHTML = items.length
    ? `<div class="pairing-head"><div><p class="kicker">Moodish Pairings · optional Instamart cart</p><h4>Make it a complete moment.</h4></div>
         <details class="pairing-why"><summary>Why these?</summary><p>Moodish maps Chinese to chilled drinks, biryani to raita, pizza or burgers to cola, chaap or tandoori food to mint and lemon, spicy food to cooling drinks, and light meals to fruit. A pairing appears only when it is available and fits the remaining budget. It never changes the main-meal ranking and stays in a separate Instamart cart.</p></details>
       </div>
       <div class="pairing-list">${items
         .map(
           (item) => `<button class="pairing-card ${selectedAddOnIds.has(item.productId) ? "selected" : ""}" type="button" data-product-id="${item.productId}" aria-pressed="${selectedAddOnIds.has(item.productId)}">
             <span class="pairing-check">${selectedAddOnIds.has(item.productId) ? "✓" : "+"}</span>
             <strong>${escapeHtml(item.name)}</strong><span class="pairing-price">₹${item.price}</span>
             <small>${escapeHtml(item.pairingReason || "Completes the meal")}</small>
           </button>`
         )
         .join("")}</div>
       <div class="pairing-summary"><span>${selectedAddOnIds.size} selected for a separate Instamart cart</span><strong>₹${items
         .filter((item) => selectedAddOnIds.has(item.productId))
         .reduce((sum, item) => sum + item.price, 0)}</strong></div>`
    : "";
  $("#pairings").querySelectorAll(".pairing-card").forEach((card) => {
    card.addEventListener("click", () => {
      if (selectedAddOnIds.has(card.dataset.productId)) selectedAddOnIds.delete(card.dataset.productId);
      else selectedAddOnIds.add(card.dataset.productId);
      renderPairings(items);
      renderCartReview();
    });
  });
}

function renderCartReview() {
  const option = currentRecommendation?.options?.find((item) => item.optionId === selectedOptionId);
  const selectedPairings = (currentRecommendation?.addOns || []).filter((item) => selectedAddOnIds.has(item.productId));
  const instamartTotal = selectedPairings.reduce((sum, item) => sum + Number(item.price || 0), 0);
  const foodTotal = Number(option?.estimatedTotal || 0);
  $("#confirmCart").disabled = !option;
  $("#cartReviewLabel").textContent = selectedPairings.length ? "Review Food + Instamart carts" : "Review Food cart";
  $("#cartReviewTotal").textContent = `₹${foodTotal + instamartTotal}`;
}

$("#confirmCart").addEventListener("click", async () => {
  if (!currentRecommendation || !selectedOptionId || !window.confirm("Prepare the selected Food and Instamart cart previews? This still will not place an order.")) return;
  const cart = await api("/api/cart/confirm", {
    method: "POST",
    body: JSON.stringify({
      recommendationId: currentRecommendation.recommendationId,
      optionId: selectedOptionId,
      addOnProductIds: [...selectedAddOnIds],
      userIdHash: authUser?.id,
      confirmed: true
    })
  });
  $("#cartOutput").classList.remove("hidden");
  const instamart = cart.instamartCartPreview;
  $("#cartOutput").textContent = [
    `FOOD CART · ${cart.foodCart.restaurant} · ₹${cart.foodCart.total}`,
    ...cart.foodCart.items.map((item) => `${item.quantity}× ${item.name}`),
    "",
    `INSTAMART CART · ₹${instamart.total}`,
    ...(instamart.items.length ? instamart.items.map((item) => `1× ${item.name}`) : ["No add-ons selected"]),
    "",
    "Separate fulfilment · Checkout stays blocked until a later final-confirmation flow."
  ].join("\n");
  if (cart.mealMemoryEntry) {
    mealMemory = [cart.mealMemoryEntry, ...mealMemory.filter((item) => item.recommendationId !== cart.mealMemoryEntry.recommendationId)].slice(0, 6);
    renderMealMemory();
    renderRailNudge();
  }
});

$("#office").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const token = beginGroupMutation();
    const session = await api("/api/group-sessions", { method: "POST", body: JSON.stringify(formJson(event.currentTarget)) });
    if (!commitGroupMutation(session, token, { force: true })) return;
    currentGroupAccessToken = session.accessToken;
    currentGroupInvitePasscode = session.invitePasscode;
    selectedGroupOptionId = null;
    selectedGroupAddOnIds = new Set();
    $("#groupPreference [name=sessionId]").value = session.sessionId;
    $("#groupPreference").classList.remove("hidden");
    $("#groupControls").classList.remove("hidden");
    $("#copyInvite").disabled = false;
    $("#copyInviteCode").disabled = false;
    $("#fillDemoTeam").disabled = false;
    renderGroup(session);
    startGroupPolling();
  } catch (error) {
    $("#groupStatus").textContent = `Could not launch enterprise lunch: ${error.message}`;
  }
});

$("#groupPreference").addEventListener("submit", async (event) => {
  event.preventDefault();
  const payload = formJson(event.currentTarget);
  const token = beginGroupMutation();
  const next = await groupApi(`/api/group-sessions/${payload.sessionId}/preferences`, payload);
  if (!commitGroupMutation(next, token)) return;
  renderGroup(currentGroupSession);
  event.currentTarget.reset();
  $("#groupPreference [name=sessionId]").value = currentGroupSession.sessionId;
});

$("#fillDemoTeam").addEventListener("click", async () => {
  if (!currentGroupSession) return;
  const token = beginGroupMutation();
  const sessionId = currentGroupSession.sessionId;
  const teammates = [
    { participantId: "anaya", dietMode: "veg", mood: "cheesy and comforting", dietaryRules: "" },
    { participantId: "kabir", dietMode: "non_veg", mood: "spicy chicken", dietaryRules: "high-protein" },
    { participantId: "meera", dietMode: "both", mood: "Chinese with a cold drink", allergies: "peanut" }
  ];
  let latest = currentGroupSession;
  for (const teammate of teammates) {
    latest = await groupApi(`/api/group-sessions/${sessionId}/preferences`, teammate);
    if (token !== groupMutationSeq) return;
  }
  if (commitGroupMutation(latest, token)) renderGroup(currentGroupSession);
});

$("#copyInvite").addEventListener("click", async () => {
  if (!currentGroupSession) return;
  const invite = `${location.origin}/?group=${encodeURIComponent(currentGroupSession.sessionId)}&action=preferences`;
  await navigator.clipboard.writeText(invite);
  flashCopyLabel($("#copyInvite"), "Private invite copied", "Copy invite");
});

$("#copyInviteCode").addEventListener("click", async () => {
  if (!currentGroupInvitePasscode) return;
  await navigator.clipboard.writeText(currentGroupInvitePasscode);
  flashCopyLabel($("#copyInviteCode"), "Team code copied", "Copy team code");
});

function flashCopyLabel(button, copiedLabel, defaultLabel) {
  button.textContent = copiedLabel;
  window.setTimeout(() => {
    button.textContent = defaultLabel;
  }, 1800);
}

$("#rankGroup").addEventListener("click", async () => {
  const token = beginGroupMutation();
  const next = await groupApi(`/api/group-sessions/${currentGroupSession.sessionId}/rank`, {});
  if (!commitGroupMutation(next, token)) return;
  selectedGroupOptionId = next.recommendation?.options?.[0]?.optionId || null;
  renderGroup(next);
  $("#groupResults").scrollIntoView({ behavior: "smooth", block: "start" });
});

$("#selectGroup").addEventListener("click", async () => {
  const token = beginGroupMutation();
  const next = await groupApi(`/api/group-sessions/${currentGroupSession.sessionId}/select`, { optionId: selectedGroupOptionId });
  if (!commitGroupMutation(next, token)) return;
  renderGroup(next);
  $("#confirmGroupCart").scrollIntoView({ behavior: "smooth", block: "center" });
});

$("#voteGroup").addEventListener("click", async () => {
  const token = beginGroupMutation();
  const next = await groupApi(`/api/group-sessions/${currentGroupSession.sessionId}/vote`, {
    participantId: authUser.id,
    optionId: selectedGroupOptionId
  });
  if (!commitGroupMutation(next, token)) return;
  renderGroup(next);
});

$("#confirmGroupCart").addEventListener("click", async () => {
  if (!window.confirm("Prepare every selected Food and Instamart cart preview? No order will be placed.")) return;
  const token = beginGroupMutation();
  const next = await groupApi(`/api/group-sessions/${currentGroupSession.sessionId}/confirm-cart`, {
    confirmed: true,
    optionId: selectedGroupOptionId,
    addOnProductIds: [...selectedGroupAddOnIds]
  });
  if (!commitGroupMutation(next, token)) return;
  if (next.mealMemoryEntry) {
    mealMemory = [
      next.mealMemoryEntry,
      ...mealMemory.filter(
        (item) => item.recommendationId !== next.mealMemoryEntry.recommendationId
      )
    ].slice(0, 6);
    renderMealMemory();
    renderRailNudge();
  }
  renderGroup(next);
});

async function groupApi(path, payload) {
  return api(path, {
    method: "POST",
    headers: currentGroupAccessToken ? { authorization: `Bearer ${currentGroupAccessToken}` } : {},
    body: JSON.stringify(payload)
  });
}

function startGroupPolling() {
  if (groupPollTimer) window.clearInterval(groupPollTimer);
  groupPollTimer = window.setInterval(refreshManagerGroupSession, 2500);
}

async function refreshManagerGroupSession() {
  if (!currentGroupSession || !currentGroupAccessToken || groupPollBusy) return;
  if (["cart_built", "cancelled", "expired"].includes(currentGroupSession.state)) {
    window.clearInterval(groupPollTimer);
    groupPollTimer = null;
    return;
  }
  groupPollBusy = true;
  const token = groupMutationSeq;
  try {
    const next = await api(`/api/group-sessions/${currentGroupSession.sessionId}`, {
      headers: { authorization: `Bearer ${currentGroupAccessToken}` }
    });
    if (token !== groupMutationSeq) return;
    if (!isFreshGroupSnapshot(next)) return;
    if (Number(next.revision || 0) === Number(currentGroupSession.revision || 0)) return;
    currentGroupSession = next;
    renderGroup(currentGroupSession);
  } catch (error) {
    console.warn("Group dashboard refresh failed", error);
  } finally {
    groupPollBusy = false;
  }
}

function renderGroup(session) {
  const count = session.responseCount || 0;
  const percent = Math.min(100, Math.round((count / session.headcount) * 100));
  $("#groupStatus").textContent = `${count} of ${session.headcount} responses · ${session.state.replaceAll("_", " ")}`;
  $("#groupProgress span").style.width = `${percent}%`;
  $("#groupInviteCode").classList.toggle("hidden", !currentGroupInvitePasscode);
  $("#groupInviteCode").textContent = currentGroupInvitePasscode
    ? `Team passcode · ${currentGroupInvitePasscode} · share it separately from the invite URL`
    : "";
  $("#rankGroup").disabled = session.state !== "collecting";
  $("#rankGroup").classList.toggle("hidden", session.state !== "collecting");
  $("#rankGroup").textContent =
    session.state === "collecting" && count >= session.headcount
      ? "All responses in: build meal plans"
      : "Close responses & build meal plans";
  $("#selectGroup").disabled = !["awaiting_manager", "voting"].includes(session.state) || !selectedGroupOptionId;
  $("#selectGroup").classList.toggle("hidden", !["awaiting_manager", "voting"].includes(session.state));
  $("#voteGroup").disabled = session.state !== "voting" || !selectedGroupOptionId;
  $("#voteGroup").classList.toggle("hidden", session.state !== "voting");
  $("#groupControls").classList.toggle(
    "hidden",
    !["collecting", "awaiting_manager", "voting"].includes(session.state)
  );
  $("#confirmGroupCart").disabled = session.state !== "awaiting_creator_confirmation";
  $("#confirmGroupCart").textContent =
    session.state === "awaiting_creator_confirmation"
      ? "Review fulfilments & confirm final carts"
      : session.state === "confirming_cart"
        ? "Confirming cart previews…"
        : "Approve a plan before final confirmation";
  $("#groupPreference").classList.toggle("hidden", session.state !== "collecting" || count >= session.headcount);
  const reviewingPlans = session.state !== "collecting";
  $("#office").classList.toggle("hidden", reviewingPlans);
  $("#groupSetupGrid").classList.toggle("review-mode", reviewingPlans);
  $("#groupShareActions").classList.toggle("hidden", reviewingPlans);
  $("#groupInviteCode").classList.toggle("hidden", reviewingPlans || !currentGroupInvitePasscode);
  renderManagerInputs(session.submissions || []);
  renderGroupCart(session);
  const options = session.recommendation?.options || session.options || [];
  if (options.length && !options.some((option) => option.optionId === selectedGroupOptionId)) {
    selectedGroupOptionId = session.selectedOptionId || options[0].optionId;
  }
  $("#groupResults").classList.toggle("hidden", !options.length);
  $("#groupOptions").innerHTML = options.map((option, index) => planCard(option, index, selectedGroupOptionId)).join("");
  $("#groupOptions").querySelectorAll(".plan-card").forEach((card) => {
    card.addEventListener("click", () => {
      selectedGroupOptionId = card.dataset.option;
      selectedGroupAddOnIds = new Set();
      renderGroup(currentGroupSession);
    });
  });
  const selectedPlan = options.find((option) => option.optionId === selectedGroupOptionId) || options[0];
  renderGroupCoverage(selectedPlan, session);
  renderGroupAddOns(selectedPlan, session);
  const nextStep = {
    collecting:
      count >= session.headcount
        ? "Everyone has responded. Build plans to compare exact coverage, split fulfilments, and any honest compromises."
        : `Waiting for ${Math.max(0, session.headcount - count)} more response${session.headcount - count === 1 ? "" : "s"}. You can close collection early when needed.`,
    awaiting_manager: "Review who gets what below, select a plan, then click “Approve this plan”.",
    voting: "Finalists are ready for the team vote. The manager can still approve a selected plan.",
    awaiting_creator_confirmation: "Plan approved. The session creator can now review every Food and Instamart fulfilment and confirm the cart previews.",
    confirming_cart: "Confirming cart previews. Swaps are locked until this finishes.",
    cart_built: `Cart previews prepared and saved to your meal memory.${
      session.cart?.instamartCartPreview?.items?.length
        ? ` Instamart includes ${session.cart.instamartCartPreview.items.map((item) => `${item.quantity || 1}× ${item.name}`).join(", ")}.`
        : ""
    } Checkout remains safely disabled.`
  }[session.state] || `Session is ${session.state.replaceAll("_", " ")}.`;
  $("#groupNextStep").textContent = nextStep;
}

function coverageStatusLabel(status) {
  if (status === "covered" || status === "satisfied") return "Covered";
  if (status === "instamart_only") return "Instamart only";
  if (status === "needs_swap") return "Needs a swap";
  if (status === "no_safe_match") return "No safe match";
  if (status === "no_reply" || status === "unanswered") return "No reply yet";
  return "Compromise";
}

function planCard(option, index, selectedId) {
  const coverage = option.coverage;
  const selected = option.optionId === selectedId;
  const sources = (option.foodSources || []).map((source) => source.restaurantName);
  const fulfilment = sources.length > 1 ? `${sources.length} kitchens` : sources[0] || option.restaurantName || "Plan";
  const tradeoffs = (option.tradeoffs || []).slice(0, 2).join(" · ");
  return `<article class="plan-card ${selected ? "selected" : ""}" data-option="${escapeHtml(option.optionId)}">
    <div class="plan-card-head">
      <div>
        <p class="kicker">${escapeHtml(option.planLabel || `Plan 0${index + 1}`)}${option.planLabelDetail ? ` · ${escapeHtml(option.planLabelDetail)}` : ""}</p>
        <h4>₹${escapeHtml(option.estimatedTotal)} <small>total</small></h4>
      </div>
      <span class="select-pill">${selected ? "Selected" : "Choose"}</span>
    </div>
    <div class="meta">
      ${coverage ? `<span>${escapeHtml(coverage.headline || coverageStatusLabel(coverage.coveredCount === coverage.totalParticipants ? "covered" : "needs_swap"))}</span>` : ""}
      ${coverage && coverage.withinBudget === false ? `<span class="warn">Over budget</span>` : ""}
      <span>${escapeHtml(fulfilment)}</span>
      ${(option.instamartItems || []).length ? `<span>+ Instamart</span>` : ""}
    </div>
    ${tradeoffs ? `<p class="reason">${escapeHtml(tradeoffs)}</p>` : ""}
  </article>`;
}

function renderGroupCoverage(option, session) {
  const board = $("#groupCoverageBoard");
  if (!option?.coverage) {
    board.classList.add("hidden");
    return;
  }
  board.classList.remove("hidden");
  const coverage = option.coverage;
  $("#coverageHeadline").textContent = coverage.headline || `${coverage.coveredCount}/${coverage.totalParticipants} covered`;
  const subline = [
    `${option.planLabel || "Plan"}: ₹${option.estimatedTotal} total · budget ₹${session.totalBudget}`,
    coverage.withinBudget === false ? "over budget" : "within budget"
  ];
  const sources = (option.foodSources || []).map((source) => source.restaurantName);
  if (sources.length > 1) subline.push(`Food split across ${sources.length} kitchens (${sources.join(", ")})`);
  else if (sources.length === 1) subline.push(`Food from ${sources[0]}`);
  if ((option.instamartItems || []).length) subline.push("Instamart: separate fulfilment");
  $("#coverageSubline").textContent = subline.join(" · ");
  const people = coverage.participants || [];
  $("#coveragePeople").innerHTML = people
    .map(
      (person) => `<article class="coverage-row status-${escapeHtml(person.status)}">
        <div class="coverage-row-main">
          <strong>${escapeHtml(person.participantId)}</strong>
          <small>Asked for “${escapeHtml(person.request)}”</small>
        </div>
        <div class="coverage-row-match">
          <span class="status-pill">${escapeHtml(person.statusLabel || coverageStatusLabel(person.status))}</span>
          <strong>${escapeHtml(person.matchedItem || "No safe match")}</strong>
          <small>${escapeHtml(person.source === "instamart" ? "Instamart · separate fulfilment" : person.source === "unavailable" ? "No safe item" : person.restaurantName || "")}</small>
        </div>
        <p>${escapeHtml(person.note || "")}</p>
      </article>`
    )
    .join("");
  renderGroupSwaps(option, session);
  renderRuleReceipt(people);
  const summaries = session.planSummaries?.[option.optionId];
  $("#copyTeamSummary").disabled = !summaries?.teamSafe;
  $("#copyManagerSummary").disabled = !summaries?.manager;
  const fallback = $("#summaryFallback");
  if (fallback) {
    fallback.value = "";
    fallback.classList.add("hidden");
  }
  const fallbackLabel = $("#summaryFallbackLabel");
  if (fallbackLabel) fallbackLabel.classList.add("hidden");
}

function renderGroupSwaps(option, session) {
  const suggestions = option.swapSuggestions || [];
  const canApply = ["awaiting_manager", "awaiting_creator_confirmation"].includes(session.state);
  $("#coverageSwaps").classList.toggle("hidden", !suggestions.length);
  $("#coverageSwapList").innerHTML = suggestions
    .map((suggestion) => {
      const typeLabel =
        suggestion.type === "safe_alternative"
          ? "Safe alternative"
          : suggestion.type === "raise_budget"
            ? "Budget swap"
            : suggestion.type === "add_kitchen"
              ? "Add a kitchen"
              : "Dish swap";
      const delta =
        Number(suggestion.priceDelta || 0) === 0
          ? "no cost change"
          : `${suggestion.priceDelta > 0 ? "+" : "-"}₹${Math.abs(suggestion.priceDelta)}`;
      const budgetNote = suggestion.type === "raise_budget" ? ` · +₹${suggestion.budgetIncreasePerPerson}/person budget` : "";
      return `<button type="button" class="swap-card ${suggestion.coversParticipant ? "covers" : "partial"}" data-suggestion="${escapeHtml(suggestion.suggestionId)}" ${canApply ? "" : "disabled"}>
        <span class="swap-tag">${typeLabel}</span>
        <strong>${escapeHtml(suggestion.message)}</strong>
        <small>After: ${escapeHtml(suggestion.headlineAfter)} · ${delta}${budgetNote}</small>
      </button>`;
    })
    .join("");
  $("#coverageSwapList").querySelectorAll("button[data-suggestion]").forEach((button) => {
    button.addEventListener("click", () => {
      const suggestion = suggestions.find((item) => item.suggestionId === button.dataset.suggestion);
      if (suggestion) applyGroupSwap(suggestion, option);
    });
  });
}

async function applyGroupSwap(suggestion, option) {
  if (!currentGroupSession) return;
  const token = beginGroupMutation();
  try {
    const next = await groupApi(`/api/group-sessions/${currentGroupSession.sessionId}/apply-swap`, {
      optionId: option.optionId,
      suggestionId: suggestion.suggestionId
    });
    if (!commitGroupMutation(next, token)) return;
    selectedGroupOptionId = next.selectedOptionId;
    selectedGroupAddOnIds = new Set();
    renderGroup(next);
  } catch (error) {
    $("#groupNextStep").textContent = `Could not apply that swap: ${error.message}`;
  }
}

function renderRuleReceipt(people) {
  const withRules = people.filter((person) => person.rules?.length);
  $("#ruleReceiptDetails").classList.toggle("hidden", !withRules.length);
  $("#ruleReceipt").innerHTML = withRules
    .map(
      (person) => `<div class="receipt-person">
        <strong>${escapeHtml(person.participantId)}</strong>
        ${person.rules
          .map(
            (rule) => `<span class="rule-check ${rule.pass === true ? "pass" : rule.pass === false ? "fail" : "unknown"}">${escapeHtml(rule.label)} ${rule.pass === true ? "✓" : rule.pass === false ? "✗" : "—"}<small>${escapeHtml(rule.detail)}</small></span>`
          )
          .join("")}
      </div>`
    )
    .join("");
}

async function copyGroupSummary(kind, buttonSelector, defaultLabel) {
  const summaries = currentGroupSession?.planSummaries?.[selectedGroupOptionId];
  const text = summaries?.[kind];
  if (!text) return;
  const fallbackCopy = () => {
    const field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.opacity = "0";
    document.body.appendChild(field);
    field.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    field.remove();
    return copied;
  };
  try {
    await navigator.clipboard.writeText(text);
    flashCopyLabel($(buttonSelector), "Copied", defaultLabel);
  } catch {
    if (fallbackCopy()) {
      flashCopyLabel($(buttonSelector), "Copied", defaultLabel);
    } else {
      const field = $("#summaryFallback");
      const label = $("#summaryFallbackLabel");
      if (field) {
        field.value = text;
        field.classList.remove("hidden");
        if (label) {
          label.textContent = kind === "manager" ? "Manual copy · Manager summary (private)" : "Manual copy · Team-safe summary";
          label.classList.remove("hidden");
        }
        field.focus();
        field.select();
      }
      $("#groupNextStep").textContent = "Copy failed in this browser. Select the summary text below and copy it manually.";
    }
  }
}

$("#copyTeamSummary").addEventListener("click", () =>
  copyGroupSummary("teamSafe", "#copyTeamSummary", "Copy team-safe summary")
);
$("#copyManagerSummary").addEventListener("click", () =>
  copyGroupSummary("manager", "#copyManagerSummary", "Copy manager summary")
);

// The confirmed cart can span multiple restaurants (`foodCarts`) when no
// single restaurant covers every teammate's request - `cart.foodCart` is
// only a first-restaurant convenience view, so the team-facing summary
// renders every entry in `foodCarts` instead, alongside the separate
// Instamart fulfilment.
function renderGroupCart(session) {
  const cart = session.cart;
  $("#groupCartPanel").classList.toggle("hidden", !cart);
  if (!cart) return;
  const foodCarts = cart.foodCarts?.length ? cart.foodCarts : cart.foodCart ? [cart.foodCart] : [];
  const instamart = cart.instamartCartPreview;
  $("#groupCartPanel").innerHTML = `
    <h4>${cart.splitOrder ? "Split across restaurants" : "Team cart"}</h4>
    ${foodCarts
      .map(
        (foodCart) => `<div class="fulfilment-block">
          <strong>${escapeHtml(foodCart.restaurant || "Swiggy Food")}</strong> · ₹${foodCart.total}
          <p>${(foodCart.items || []).map((item) => `${item.quantity}× ${escapeHtml(item.name)}`).join(" + ")}</p>
        </div>`
      )
      .join("")}
    ${
      instamart?.items?.length
        ? `<div class="fulfilment-block">
            <strong>Instamart</strong> · ₹${instamart.total} · separate fulfilment
            <p>${instamart.items.map((item) => `${item.quantity || 1}× ${escapeHtml(item.name)}`).join(" + ")}</p>
          </div>`
        : ""
    }
  `;
}

function renderGroupAddOns(option, session) {
  const addOns = option?.groupAddOns || [];
  const canChoose = ["awaiting_manager", "voting", "awaiting_creator_confirmation"].includes(session.state);
  $("#groupAddOnPanel").classList.toggle("hidden", !addOns.length || !canChoose);
  $("#groupAddOnOptions").innerHTML = addOns
    .map(
      (item) => `<button type="button" class="${selectedGroupAddOnIds.has(item.productId) ? "selected" : ""}" data-group-addon="${item.productId}">
        <span><strong>${escapeHtml(item.name)}</strong><small>${item.quantity} for the team · separate Instamart fulfilment</small></span>
        <b>+ ₹${item.groupTotal}</b>
      </button>`
    )
    .join("");
  $("#groupAddOnOptions").querySelectorAll("button").forEach((button) => {
    button.addEventListener("click", () => {
      const productId = button.dataset.groupAddon;
      selectedGroupAddOnIds =
        selectedGroupAddOnIds.has(productId) ? new Set() : new Set([productId]);
      renderGroupAddOns(option, session);
    });
  });
}

function renderManagerInputs(submissions) {
  $("#managerInputReview").classList.toggle("hidden", !submissions.length);
  $("#managerInputs").innerHTML = submissions
    .map(
      (submission) => `<article>
        <div><strong>${escapeHtml(submission.participantId)}</strong><span>${escapeHtml(formatDietMode(submission.dietMode))}</span></div>
        <p>${escapeHtml(submission.mood || "No specific craving")}</p>
        <small>${[
          submission.dietaryRules?.length ? `Rules: ${submission.dietaryRules.join(", ")}` : null,
          submission.allergies?.length ? `Allergies: ${submission.allergies.join(", ")}` : null
        ].filter(Boolean).map(escapeHtml).join(" · ") || "No additional restrictions"}</small>
      </article>`
    )
    .join("");
}

function formatDietMode(mode) {
  if (mode === "non_veg") return "Non-veg";
  if (mode === "veg") return "Veg";
  return "Veg & non-veg";
}

async function openParticipantInvite(sessionId) {
  $("#loginGate").classList.add("hidden");
  $("#product").classList.add("hidden");
  $("#participantGate").classList.remove("hidden");
  try {
    participantSession = await api(`/api/group-sessions/${encodeURIComponent(sessionId)}`);
    participantAccessGranted = !participantSession.invitePasscodeRequired;
    renderParticipantSession();
  } catch (error) {
    $("#participantSessionSummary").textContent = "This invite is unavailable.";
    $("#participantStage").innerHTML = `<div class="stage-message error"><strong>We couldn’t open this team meal.</strong><span>${escapeHtml(error.message)}</span></div>`;
  }
}

function renderParticipantSession() {
  const session = participantSession;
  const collected = `${session.responseCount} of ${session.headcount} people have responded`;
  $("#participantSessionSummary").textContent = `Team lunch · up to ₹${session.budgetPerPerson} per person · ${collected}`;
  const collecting = session.state === "collecting";
  const voting = session.state === "voting" && (session.options || []).length > 0;
  $("#participantAccessForm").classList.toggle("hidden", participantAccessGranted);
  if (!participantAccessGranted) {
    $("#participantPreferenceForm").classList.add("hidden");
    $("#participantVote").classList.add("hidden");
    $("#participantStage").innerHTML = `<div class="stage-message"><strong>Enter the team passcode to participate.</strong><span>The invite URL can show safe lunch progress, but it cannot submit preferences or votes by itself.</span></div>`;
    return;
  }
  $("#participantPreferenceForm").classList.toggle("hidden", !collecting || participantSubmitted);
  $("#participantVote").classList.toggle("hidden", !voting);

  if (collecting && participantSubmitted) {
    $("#participantStage").innerHTML = `<div class="stage-message success"><strong>Your preferences are saved.</strong><span>Return to this same link after the manager closes collection. If this lunch uses team voting, the finalists will appear here.</span></div>`;
  } else if (collecting) {
    $("#participantStage").innerHTML = `<div class="stage-message"><strong>Step 1 · Share your boundaries and craving</strong><span>This is not the vote yet. Once collection closes, this same link becomes the voting page when “Team votes” is selected.</span></div>`;
  } else if (voting) {
    $("#participantStage").innerHTML = participantVoted
      ? `<div class="stage-message success"><strong>Your vote is saved.</strong><span>You can still change it while voting remains open by selecting another finalist.</span></div>`
      : `<div class="stage-message voting"><strong>Step 2 · Vote on the finalists</strong><span>Select one plan below. Individual votes are counted without exposing dietary details.</span></div>`;
    participantSelectedOptionId ||= session.options[0]?.optionId || null;
    $("#participantOptions").innerHTML = session.options
      .map((option, index) => optionCard(option, index, participantSelectedOptionId))
      .join("");
    $("#participantOptions").querySelectorAll(".option-card").forEach((card) => {
      card.addEventListener("click", () => {
        participantSelectedOptionId = card.dataset.option;
        renderParticipantSession();
      });
    });
    $("#participantVoteButton").disabled = !participantSelectedOptionId;
  } else {
    const messages = {
      locked: "Collection has closed. Moodish is preparing the finalists.",
      ranking: "Moodish is ranking group-safe meal plans now.",
      awaiting_manager: "Finalists are ready and awaiting the manager’s decision.",
      awaiting_creator_confirmation: "A plan is approved and awaiting the creator’s final cart review.",
      cart_built: "The team meal cart has been prepared.",
      expired: "This team meal invite has expired.",
      cancelled: "This team meal was cancelled."
    };
    $("#participantStage").innerHTML = `<div class="stage-message"><strong>${escapeHtml(messages[session.state] || "This lunch is being updated.")}</strong><span>Use refresh to check the latest status.</span></div>`;
  }
}

$("#participantAccessForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const passcode = String(formJson(event.currentTarget).invitePasscode || "").trim().toUpperCase();
  try {
    participantSession = await api(`/api/group-sessions/${participantSession.sessionId}/access`, {
      method: "POST",
      body: JSON.stringify({ invitePasscode: passcode })
    });
    participantInvitePasscode = passcode;
    participantAccessGranted = true;
    renderParticipantSession();
  } catch (error) {
    $("#participantStage").innerHTML = `<div class="stage-message error"><strong>That team passcode did not work.</strong><span>${escapeHtml(error.message)}</span></div>`;
  }
});

$("#participantPreferenceForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const payload = formJson(event.currentTarget);
  participantSession = await api(`/api/group-sessions/${participantSession.sessionId}/preferences`, {
    method: "POST",
    body: JSON.stringify({ ...payload, invitePasscode: participantInvitePasscode })
  });
  participantSubmitted = true;
  window.localStorage.setItem(`moodish-participant:${participantSession.sessionId}`, payload.participantId);
  renderParticipantSession();
});

document.querySelectorAll(".segmented").forEach((group) => {
  group.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-value]");
    if (!button) return;
    group.querySelectorAll("button").forEach((item) => item.classList.toggle("selected", item === button));
    group.parentElement.querySelector(`input[name="${group.dataset.field}"]`).value = button.dataset.value;
  });
});

$("#participantVoteButton").addEventListener("click", async () => {
  const participantId =
    $("#participantVoterId").value.trim() ||
    window.localStorage.getItem(`moodish-participant:${participantSession.sessionId}`);
  if (!participantId) {
    $("#participantVoterId").focus();
    return;
  }
  participantSession = await api(`/api/group-sessions/${participantSession.sessionId}/vote`, {
    method: "POST",
    body: JSON.stringify({ participantId, optionId: participantSelectedOptionId, invitePasscode: participantInvitePasscode })
  });
  participantVoted = true;
  renderParticipantSession();
});

$("#refreshParticipant").addEventListener("click", async () => {
  if (!participantSession) return;
  participantSession = await api(`/api/group-sessions/${participantSession.sessionId}`);
  renderParticipantSession();
});

function renderMealMemory() {
  $("#memoryCount").textContent = mealMemory.length;
  $("#mealMemoryList").innerHTML = mealMemory.length
    ? mealMemory
        .slice(0, 3)
        .map(
          (meal) => `<article>
            <strong>${escapeHtml(meal.items?.[0]?.name || meal.restaurantName || "Meal plan")}</strong>
            <small>${escapeHtml(meal.restaurantName || meal.cuisine || "")}${meal.foodTotal ? ` · Food ₹${meal.foodTotal}` : ""}</small>
            ${
              meal.addOns?.length
                ? `<small class="memory-addon">+ ${escapeHtml(meal.addOns.map((item) => item.name).join(", "))} · Instamart ₹${meal.instamartTotal || 0}</small>`
                : ""
            }
          </article>`
        )
        .join("")
    : "<small>No confirmed meal plans yet. Your first reviewed cart will appear here.</small>";
}

function renderRailNudge() {
  const hour = new Date().getHours();
  const moment = hour < 11 ? "Breakfast energy" : hour < 16 ? "Lunch window" : hour < 19 ? "Evening bite" : "Dinner mood";
  $("#momentNudge").textContent = mealMemory[0]
    ? `It’s ${moment.toLowerCase()}. We can stay familiar or make a clean break from your last ${mealMemory[0].cuisine || "meal"}. What sounds better?`
    : `It’s ${moment.toLowerCase()}. Start with a feeling and I’ll ask only for anything essential that’s missing.`;
  $("#quickReplies").innerHTML = "";
  updateMealDial();
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function wait(milliseconds) {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

boot();
