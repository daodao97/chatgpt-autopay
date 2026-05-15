import { chromium } from "playwright";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanupCdpContext,
  createAutomationContext,
  maximizePageWindow,
} from "./lib/cdp.js";
import { loadEnvFile } from "./lib/env.js";
import { redactFrameUrl, redactObject, redactUrl } from "./lib/redact.js";
import { extractAccessToken, extractCookieExpires, extractSessionToken } from "./lib/session.js";
import { normalizeSpace, safePathPart, timestampForPath } from "./lib/text.js";

loadEnvFile(".env");

let cdpUrl = process.env.CDP_URL || "";
let submitPayment = process.env.SUBMIT_PAYMENT?.toLowerCase() === "true";
let submitErrorWaitMs = Number.parseInt(process.env.SUBMIT_ERROR_WAIT_MS || "125000", 10);
let waitForManualAction = process.env.WAIT_FOR_MANUAL_ACTION?.toLowerCase() === "true";
let manualActionWaitMs = Number.parseInt(process.env.MANUAL_ACTION_WAIT_MS || "180000", 10);
let useIsolatedContext = process.env.USE_ISOLATED_CONTEXT?.toLowerCase() !== "false";
let closePagesOnFinish = process.env.CLOSE_PAGES_ON_FINISH?.toLowerCase() !== "false";
let sessionPath = process.env.SESSION_JSON || "session.json";
let sku = (process.env.SKU || process.argv[2] || "prolite").toLowerCase();
let checkoutBaseUrl = process.env.CHECKOUT_BASE_URL || "https://chatgpt.com/checkout/openai_llc";
let screenshotsEnabled = process.env.SCREENSHOTS?.toLowerCase() !== "false";
let screenshotsDir = process.env.SCREENSHOT_DIR || join("artifacts", "chatgpt-checkout", timestampForPath(new Date()));
let screenshotIndex = 0;

const skuPresets = {
  "5x": {
    planName: "chatgptprolite",
    billingDetails: { country: "EG", currency: "EGP" },
  },
  prolite: {
    planName: "chatgptprolite",
    billingDetails: { country: "EG", currency: "EGP" },
  },
  "20x": {
    planName: "chatgptpro",
    billingDetails: { country: "PH", currency: "PHP" },
  },
  pro: {
    planName: "chatgptpro",
    billingDetails: { country: "PH", currency: "PHP" },
  },
  plus: {
    planName: "chatgptplusplan",
    billingDetails: { country: "PH", currency: "PHP" },
  },
  go: {
    planName: "chatgptgoplan",
    billingDetails: { country: "IN", currency: "INR" },
  },
};

let mock = {
  cardNumber: process.env.MOCK_CARD_NUMBER || "4242424242424242",
  cardExpiry: process.env.MOCK_CARD_EXPIRY || "12 / 30",
  cardCvc: process.env.MOCK_CARD_CVC || "123",
  cardholderName: process.env.MOCK_CARDHOLDER_NAME || "Test User",
  billingCountry: process.env.MOCK_BILLING_COUNTRY || "US",
  billingAddressLine1: process.env.MOCK_BILLING_ADDRESS_LINE1 || "123 Main St",
  billingAddressLine2: process.env.MOCK_BILLING_ADDRESS_LINE2 || "",
  billingCity: process.env.MOCK_BILLING_CITY || "San Francisco",
  billingState: process.env.MOCK_BILLING_STATE || "CA",
  billingPostalCode: process.env.MOCK_BILLING_POSTAL_CODE || "94105",
};

export async function runChatgptCheckout(request, emit = defaultEmit) {
  currentEmit = emit || defaultEmit;
  configureFromRequest(request);

  if (!cdpUrl) {
    throw new Error("Set CDP_URL before running this script.");
  }

  const session = request.session || readSessionFromPath(sessionPath);
  const accessToken = extractAccessToken(session);
  const checkoutRequest = buildCheckoutRequest(sku);
  const browser = await chromium.connectOverCDP(cdpUrl);
  let activeContext = null;
  let activePage = null;
  let isolatedContext = false;

  try {
    const contextState = await createAutomationContext(browser, useIsolatedContext, emitCdpLog);
    const context = contextState.context;
    isolatedContext = contextState.isolated;
    activeContext = context;
    await maybeInjectSessionCookie(context, session);
    const page = await openOrCreateCheckoutPage(context, checkoutRequest, accessToken, session);
    activePage = page;

    await page.waitForLoadState("domcontentloaded", { timeout: 30_000 }).catch(() => {});
    await captureScreenshot(page, "checkout-ready");

    logInfo(`Using checkout page: ${redactUrl(page.url())}`);
    await printSubscriptionPlanInfo(page, checkoutRequest);
    await maybeSelectPlan(page, sku);
    await captureScreenshot(page, "plan-selected");
    await fillPaymentForm(page);
    await captureScreenshot(page, "form-filled");

    if (submitPayment) {
      const outcome = await submitAndWaitForOutcome(page);
      await captureScreenshot(page, `submit-${outcome.status}`);
      if (outcome.status === "error" && outcome.errors?.length > 0) {
        printErrorTexts("ChatGPT checkout errors detected after submit:", outcome.errors);
        throw new Error("ChatGPT checkout errors detected after submit.");
      } else if (outcome.status === "blocked") {
        logError(outcome.details.type === "hcaptcha"
          ? "ChatGPT checkout requires manual hCaptcha verification:"
          : "ChatGPT checkout requires manual action:");
        logError(JSON.stringify(outcome.details, null, 2));
        throw new Error("ChatGPT checkout requires manual action.");
      } else if (outcome.status === "no-effect") {
        logError("Subscribe click did not produce a detectable page state change:");
        logError(JSON.stringify(outcome.details, null, 2));
        throw new Error("Subscribe click did not produce a detectable page state change.");
      } else if (outcome.status === "pending") {
        logError("ChatGPT checkout submit did not reach a confirmed success state before timeout:");
        logError(JSON.stringify(outcome.details, null, 2));
        throw new Error("ChatGPT checkout submit did not reach a confirmed success state before timeout.");
      } else if (outcome.status !== "success") {
        logError("ChatGPT checkout submit reached an unrecognized outcome:");
        logError(JSON.stringify(outcome.details || {}, null, 2));
        throw new Error(`ChatGPT checkout submit reached an unrecognized outcome: ${outcome.status}`);
      } else {
        logInfo(`ChatGPT checkout submit outcome: ${outcome.status}.`);
        logInfo(`Current page after submit: ${redactUrl(page.url())}`);
      }
    } else {
      logInfo("SUBMIT_PAYMENT is not true; filled ChatGPT checkout form but did not click Subscribe.");
    }
  } catch (error) {
    if (activePage) {
      await captureScreenshot(activePage, "error");
    }
    throw error;
  } finally {
    await cleanupCdpContext(browser, activeContext, activePage, { isolatedContext, closePagesOnFinish, emit: emitCdpLog });
    if (typeof browser.disconnect === "function") {
      await browser.disconnect();
    }
    currentEmit = defaultEmit;
  }
}

function configureFromRequest(request = {}) {
  cdpUrl = request.cdpUrl || process.env.CDP_URL || "";
  submitPayment = request.submitPayment === true;
  submitErrorWaitMs = Number.parseInt(String(request.submitErrorWaitMs || process.env.SUBMIT_ERROR_WAIT_MS || "125000"), 10);
  waitForManualAction = request.waitForManualAction === true;
  manualActionWaitMs = Number.parseInt(String(request.manualActionWaitMs || process.env.MANUAL_ACTION_WAIT_MS || "180000"), 10);
  useIsolatedContext = request.useIsolatedContext !== false;
  closePagesOnFinish = request.closePagesOnFinish !== false;
  sessionPath = request.sessionPath || process.env.SESSION_JSON || "session.json";
  sku = (request.sku || process.env.SKU || "prolite").toLowerCase();
  checkoutBaseUrl = request.checkoutBaseUrl || process.env.CHECKOUT_BASE_URL || "https://chatgpt.com/checkout/openai_llc";
  screenshotsEnabled = request.screenshotsEnabled ?? (process.env.SCREENSHOTS?.toLowerCase() !== "false");
  screenshotsDir = request.screenshotDir || process.env.SCREENSHOT_DIR || join("artifacts", "chatgpt-checkout", timestampForPath(new Date()));
  screenshotIndex = 0;
  mock = {
    cardNumber: request.card?.number || process.env.MOCK_CARD_NUMBER || "4242424242424242",
    cardExpiry: request.card?.expiry || process.env.MOCK_CARD_EXPIRY || "12 / 30",
    cardCvc: request.card?.cvc || process.env.MOCK_CARD_CVC || "123",
    cardholderName: request.card?.name || process.env.MOCK_CARDHOLDER_NAME || "Test User",
    billingCountry: request.address?.country || process.env.MOCK_BILLING_COUNTRY || "US",
    billingAddressLine1: request.address?.line1 || process.env.MOCK_BILLING_ADDRESS_LINE1 || "123 Main St",
    billingAddressLine2: request.address?.line2 || process.env.MOCK_BILLING_ADDRESS_LINE2 || "",
    billingCity: request.address?.city || process.env.MOCK_BILLING_CITY || "San Francisco",
    billingState: request.address?.state || process.env.MOCK_BILLING_STATE || "CA",
    billingPostalCode: request.address?.postalCode || process.env.MOCK_BILLING_POSTAL_CODE || "94105",
  };
}

function readSessionFromPath(path) {
  if (!existsSync(path)) throw new Error(`Session file not found: ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function defaultEmit(event) {
  const writer = event.type === "stderr" || event.type === "error" ? console.error : event.type === "warn" ? console.warn : console.log;
  writer(event.message);
}

let currentEmit = defaultEmit;
function logInfo(message) { currentEmit({ type: "stdout", message: String(message) }); }
function logError(message) { currentEmit({ type: "stderr", message: String(message) }); }
function logWarn(message) { currentEmit({ type: "warn", message: String(message) }); }
function emitCdpLog(type, message) { currentEmit({ type: type === "status" ? "stdout" : type, message: String(message) }); }

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFile(".env");
  runChatgptCheckout({
    cdpUrl: process.env.CDP_URL || "",
    sessionPath: process.env.SESSION_JSON || "session.json",
    sku: process.env.SKU || process.argv[2] || "prolite",
    submitPayment: process.env.SUBMIT_PAYMENT?.toLowerCase() === "true",
    waitForManualAction: process.env.WAIT_FOR_MANUAL_ACTION?.toLowerCase() === "true",
    useIsolatedContext: process.env.USE_ISOLATED_CONTEXT?.toLowerCase() !== "false",
    closePagesOnFinish: process.env.CLOSE_PAGES_ON_FINISH?.toLowerCase() !== "false",
  }).catch(error => {
    logError(error.message);
    process.exitCode = 1;
  });
}

function printErrorTexts(title, errors) {
  logError(title);

  const texts = [...new Set((errors || [])
    .map(error => normalizeSpace(error?.text || ""))
    .filter(Boolean))];

  if (texts.length > 0) {
    for (const text of texts) logError(text);
    return;
  }

  for (const error of errors || []) {
    const fallback = normalizeSpace(error?.label || error?.fieldSelector || error?.selector || "Unknown checkout error");
    logError(fallback);
  }
}

async function openOrCreateCheckoutPage(context, checkoutRequest, fallbackAccessToken, session) {
  const openPage = await findCheckoutPage(context);
  if (openPage) {
    await maximizePageWindow(openPage);
    return openPage;
  }

  const page = context.pages().find(item => item.url().startsWith("https://chatgpt.com")) || await context.newPage();
  await maximizePageWindow(page);
  await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded", timeout: 60_000 });
  await captureScreenshot(page, "chatgpt-home");
  await maybeInjectSessionCookieWithPage(context, page, session);
  await captureScreenshot(page, "session-cookie-checked");

  const checkoutSessionId = await createCheckoutSessionInPage(page, checkoutRequest, fallbackAccessToken);
  const checkoutUrl = `${checkoutBaseUrl}/${checkoutSessionId}`;

  logInfo(`Created checkout session for ${checkoutRequest.planName} (${checkoutRequest.billingDetails.country}/${checkoutRequest.billingDetails.currency}).`);
  logInfo(`Checkout URL: ${redactUrl(checkoutUrl)}`);
  await captureScreenshot(page, "checkout-created");

  await gotoCheckoutUrl(page, checkoutUrl, session);

  return page;
}

async function gotoCheckoutUrl(page, checkoutUrl, session) {
  await page.goto(checkoutUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await captureScreenshot(page, "checkout-goto-first");

  if (isCheckoutUrl(page.url())) {
    return;
  }

  await maybeInjectSessionCookieWithPage(page.context(), page, session);
  await captureScreenshot(page, "checkout-redirected-before-retry");
  await page.goto(checkoutUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await captureScreenshot(page, "checkout-goto-retry");

  if (!isCheckoutUrl(page.url())) {
    throw new Error(`Checkout page redirected away from checkout. Current URL: ${redactUrl(page.url())}`);
  }
}

async function findCheckoutPage(context) {
  const pages = context.pages();
  const checkoutPage = pages.find(page => isCheckoutUrl(page.url()));

  if (checkoutPage) return checkoutPage;

  return null;
}

function isCheckoutUrl(url) {
  return /chatgpt\.com\/checkout\/openai_llc/.test(url);
}

function isSuccessUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    if (!/^(chat\.openai\.com|chatgpt\.com|auth\.openai\.com|wild-ai-qa\.bihu\.it)$/.test(parsed.hostname)) {
      return false;
    }
    return !/^\/checkout\/openai_llc(?:\/|$)/.test(parsed.pathname);
  } catch {
    return false;
  }
}

async function createCheckoutSessionInPage(page, checkoutRequest, fallbackAccessToken) {
  const payload = {
    entry_point: process.env.ENTRY_POINT || "all_plans_pricing_modal",
    plan_name: checkoutRequest.planName,
    billing_details: checkoutRequest.billingDetails,
    checkout_ui_mode: process.env.CHECKOUT_UI_MODE || "custom",
  };

  const result = await page.evaluate(async ({ payload, fallbackAccessToken }) => {
    const sessionResponse = await fetch("/api/auth/session");
    const sessionData = await sessionResponse.json().catch(() => ({}));
    const accessToken = sessionData.accessToken || fallbackAccessToken;

    if (!accessToken) {
      return {
        ok: false,
        status: sessionResponse.status,
        data: { message: "Unable to read accessToken from /api/auth/session" },
      };
    }

    const response = await fetch("/backend-api/payments/checkout", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(async () => ({
      message: await response.text().catch(() => ""),
    }));

    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  }, { payload, fallbackAccessToken });

  if (!result.ok || !result.data?.checkout_session_id) {
    throw new Error(`Checkout request failed: ${result.status} ${JSON.stringify(redactObject(result.data))}`);
  }

  return result.data.checkout_session_id;
}

function buildCheckoutRequest(sku) {
  const preset = skuPresets[sku] || null;
  const planName = process.env.PLAN_NAME || preset?.planName;
  const billingDetails = {
    country: process.env.COUNTRY || preset?.billingDetails.country,
    currency: process.env.CURRENCY || preset?.billingDetails.currency,
  };

  if (!planName || !billingDetails.country || !billingDetails.currency) {
    throw new Error("Set SKU=prolite|pro|plus|go, or provide PLAN_NAME, COUNTRY, and CURRENCY.");
  }

  return { planName, billingDetails };
}

async function maybeInjectSessionCookie(context, session) {
  const sessionToken = extractSessionToken(session);
  if (!sessionToken) return;

  const existingCookie = await findChatGptSessionCookie(context);
  if (existingCookie) {
    logInfo("ChatGPT session cookie already exists; skipping session cookie injection.");
    return;
  }

  const baseCookie = {
    name: "__Secure-next-auth.session-token",
    value: sessionToken,
    expires: extractCookieExpires(session),
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
  };

  const cookieAttempts = [
    { ...baseCookie, url: "https://chatgpt.com" },
    { ...baseCookie, domain: ".chatgpt.com", path: "/" },
  ];

  let lastError = null;
  for (const cookie of cookieAttempts) {
    try {
      await context.addCookies([cookie]);
      logInfo("ChatGPT session cookie injected.");
      return;
    } catch (error) {
      lastError = error;
    }
  }

  logWarn(`ChatGPT session cookie injection skipped: ${lastError?.message || "unknown error"}`);
}

async function maybeInjectSessionCookieWithPage(context, page, session) {
  const sessionToken = extractSessionToken(session);
  if (!sessionToken) return false;

  const existingCookie = await findChatGptSessionCookie(context);
  if (existingCookie) {
    logInfo("ChatGPT session cookie already exists before page-level injection.");
    return true;
  }

  if (await maybeInjectSessionCookieViaCdp(page, session)) {
    return true;
  }

  return await maybeInjectSessionCookieInPage(page, session);
}

async function maybeInjectSessionCookieViaCdp(page, session) {
  const sessionToken = extractSessionToken(session);
  if (!sessionToken) return false;

  const result = await page.context().newCDPSession(page)
    .then(async client => {
      try {
        await client.send("Network.enable");
        const response = await client.send("Network.setCookie", {
          name: "__Secure-next-auth.session-token",
          value: sessionToken,
          domain: ".chatgpt.com",
          path: "/",
          expires: extractCookieExpires(session),
          httpOnly: true,
          secure: true,
          sameSite: "Lax",
          url: "https://chatgpt.com",
        });
        await client.detach().catch(() => {});
        return { ok: response?.success !== false };
      } catch (error) {
        await client.detach().catch(() => {});
        return { ok: false, error: error.message };
      }
    })
    .catch(error => ({ ok: false, error: error.message }));

  if (result.ok) {
    logInfo("ChatGPT session cookie injected via page CDP.");
  } else {
    logWarn(`Page CDP session cookie injection skipped: ${result.error || "Network.setCookie returned false"}`);
  }

  return result.ok;
}

async function maybeInjectSessionCookieInPage(page, session) {
  const sessionToken = extractSessionToken(session);
  if (!sessionToken) return false;

  const result = await page.evaluate(({ sessionToken, expires }) => {
    const existing = document.cookie
      .split(";")
      .map(item => item.trim())
      .find(item => item.startsWith("__Secure-next-auth.session-token="));

    if (existing) return { ok: true, skipped: true };

    document.cookie = [
      `__Secure-next-auth.session-token=${encodeURIComponent(sessionToken)}`,
      `expires=${new Date(expires * 1000).toUTCString()}`,
      "path=/",
      "domain=.chatgpt.com",
      "Secure",
      "SameSite=Lax",
    ].join("; ");

    const injected = document.cookie
      .split(";")
      .map(item => item.trim())
      .some(item => item.startsWith("__Secure-next-auth.session-token="));

    return { ok: injected, skipped: false };
  }, {
    sessionToken,
    expires: extractCookieExpires(session),
  }).catch(error => ({ ok: false, error: error.message }));

  if (result.ok && !result.skipped) {
    logInfo("ChatGPT session cookie injected in page context.");
  } else if (!result.ok) {
    logWarn(`Page-context session cookie injection skipped: ${result.error || "cookie was not visible after write"}`);
  }

  return result.ok;
}

async function findChatGptSessionCookie(context) {
  const cookies = await context.cookies("https://chatgpt.com").catch(() => []);
  return cookies.find(cookie => [
    "__Secure-next-auth.session-token",
    "__Host-next-auth.session-token",
    "next-auth.session-token",
  ].includes(cookie.name));
}

async function printSubscriptionPlanInfo(page, checkoutRequest) {
  const info = await waitForSubscriptionPlanInfo(page, checkoutRequest);

  logInfo(`Subscription plan: ${info.planName || "unknown"}`);

  if (info.dueToday) {
    logInfo(`Subscription due today: ${info.dueToday}`);
  }

  if (info.monthlyPrice) {
    logInfo(`Subscription monthly price: ${info.monthlyPrice}`);
  }

  if (info.tax) {
    logInfo(`Subscription tax: ${info.tax}`);
  }

  if (info.renewalText) {
    logInfo(`Subscription renewal: ${info.renewalText}`);
  }

  if (info.selectedPlanText) {
    logInfo(`Subscription selected option: ${info.selectedPlanText}`);
  }

  logInfo(`Subscription info source: ${info.source}`);
}

async function waitForSubscriptionPlanInfo(page, checkoutRequest) {
  const startedAt = Date.now();
  let info = subscriptionFallbackInfo(checkoutRequest, "fallback-before-render");

  while (Date.now() - startedAt < 5_000) {
    info = await getSubscriptionPlanInfo(page);

    if (info.planName || info.dueToday || info.selectedPlanText) {
      return applySubscriptionFallback(info, checkoutRequest);
    }

    await page.waitForTimeout(250);
  }

  return applySubscriptionFallback(info, checkoutRequest);
}

async function getSubscriptionPlanInfo(page) {
  return await page.evaluate(() => {
    function normalizeSpace(value) {
      return String(value || "").replace(/\s+/g, " ").trim();
    }

    function isVisible(element) {
      if (!(element instanceof Element)) return false;
      if (element.closest('[aria-hidden="true"]')) return false;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    const bodyText = normalizeSpace(document.body?.innerText || document.body?.textContent || "");
    const selectedPlan = Array.from(document.querySelectorAll('[role="radio"][aria-checked="true"], input[type="radio"]:checked'))
      .find(isVisible);
    const selectedPlanText = selectedPlan ? normalizeSpace(selectedPlan.innerText || selectedPlan.textContent || "") : "";
    const selectedPlanId = selectedPlan?.id || "";
    const sourceText = selectedPlanText || bodyText;
    const amountPattern = /(?:E£|US\$|\$|€|£|₱|₹)\s?\d[\d,.]*/g;

    const explicitPlanMatch = bodyText.match(/\b(Plus|Pro|Team|Go|Pro Lite)\s+plan\b/i);
    const selectedPlanMatch = selectedPlanText.match(/\b(5x|20x|Plus|Pro|Team|Go|Pro Lite)\b/i);
    const planName = explicitPlanMatch?.[0]
      || (selectedPlanId ? selectedPlanId.replace(/^chatgpt/i, "ChatGPT ") : "")
      || selectedPlanMatch?.[0]
      || "";

    const dueMatch = bodyText.match(/Due today\s*((?:E£|US\$|\$|€|£|₱|₹)\s?\d[\d,.]*)/i);
    const taxMatch = bodyText.match(/(?:Sales\s+)?Tax(?:\s*\([^)]*\))?\s*((?:E£|US\$|\$|€|£|₱|₹)\s?\d[\d,.]*)/i);
    const monthlyMatch = bodyText.match(/((?:E£|US\$|\$|€|£|₱|₹)\s?\d[\d,.]*)\s*\/\s*month/i)
      || sourceText.match(/((?:E£|US\$|\$|€|£|₱|₹)\s?\d[\d,.]*)\s*\/\s*month/i);
    const renewalMatch = bodyText.match(/Renews monthly until cancelled\.\s*(.*?charged\.)/i);
    const amountCandidates = Array.from(new Set(bodyText.match(amountPattern) || []));

    return {
      planName: normalizeSpace(planName),
      dueToday: normalizeSpace(dueMatch?.[1] || ""),
      monthlyPrice: normalizeSpace(monthlyMatch?.[1] || ""),
      tax: normalizeSpace(taxMatch?.[1] || ""),
      renewalText: normalizeSpace(renewalMatch?.[0] || ""),
      selectedPlanText: normalizeSpace(selectedPlanText),
      amountCandidates,
      source: selectedPlanText ? "selected-radio-and-body" : "body-text",
    };
  }).catch(error => ({
    planName: "",
    dueToday: "",
    monthlyPrice: "",
    tax: "",
    renewalText: "",
    selectedPlanText: "",
    amountCandidates: [],
    source: `error:${error.message}`,
  }));
}

function applySubscriptionFallback(info, checkoutRequest) {
  const fallback = subscriptionFallbackInfo(checkoutRequest, info.source || "fallback");

  return {
    ...info,
    planName: info.planName || fallback.planName,
    source: info.planName || info.dueToday || info.selectedPlanText
      ? info.source
      : fallback.source,
  };
}

function subscriptionFallbackInfo(checkoutRequest, source) {
  const planNames = {
    chatgptplusplan: "Plus plan",
    chatgptproplan: "Pro plan",
    chatgptpro: "Pro plan",
    chatgptprolite: "Pro Lite plan",
    chatgptgoplan: "Go plan",
    chatgptteamplan: "Team plan",
  };

  return {
    planName: planNames[checkoutRequest.planName] || checkoutRequest.planName || "",
    dueToday: "",
    monthlyPrice: "",
    tax: "",
    renewalText: "",
    selectedPlanText: "",
    amountCandidates: [],
    source,
  };
}

async function maybeSelectPlan(page, sku) {
  if (!sku) return;

  const planIdBySku = {
    prolite: "chatgptprolite",
    "5x": "chatgptprolite",
    pro: "chatgptpro",
    "20x": "chatgptpro",
  };
  const planId = planIdBySku[sku];

  if (!planId) return;

  const plan = page.locator(`#${planId}`);
  if (await plan.count() === 0) {
    logInfo(`Plan ${planId} not found; keeping current plan.`);
    return;
  }

  const checked = await plan.getAttribute("aria-checked").catch(() => "false");
  if (checked === "true") {
    logInfo(`Plan already selected: ${planId}.`);
    return;
  }

  await plan.scrollIntoViewIfNeeded();
  await plan.click();
  logInfo(`Selected plan: ${planId}.`);
}

async function fillPaymentForm(page) {
  await waitForPaymentSurface(page);

  await fillAnywhere(page, cardNumberSelectors(), mock.cardNumber, "card number");
  await fillAnywhere(page, expirySelectors(), mock.cardExpiry, "card expiry");
  await fillAnywhere(page, cvcSelectors(), mock.cardCvc, "card CVC");

  logInfo("Card fields filled.");

  await fillBillingAddress(page, "initial");
}

async function fillBillingAddress(page, passName, options = {}) {
  const shouldLog = options.log !== false;
  const addressStatuses = {
    country: await setOptional(page, countrySelectors(), countryValues(mock.billingCountry)),
    name: await fillOptional(page, nameSelectors(), mock.cardholderName),
    line1: await fillOptional(page, addressLine1Selectors(), mock.billingAddressLine1),
    line2: mock.billingAddressLine2
      ? await fillOptional(page, addressLine2Selectors(), mock.billingAddressLine2)
      : "skipped",
    city: await fillOptional(page, citySelectors(), mock.billingCity),
    state: mock.billingState
      ? await setOptional(page, stateSelectors(), [mock.billingState])
      : "skipped",
    postalCode: await fillOptional(page, postalSelectors(), mock.billingPostalCode),
  };

  const renderedAddressFields = Object.entries(addressStatuses)
    .filter(([field, status]) => field !== "line2" && status !== "not_found" && status !== "skipped")
    .map(([field]) => field);

  if (renderedAddressFields.length === 0) {
    if (shouldLog) logInfo(`Billing address fields were not rendered by this checkout (${passName}).`);
  } else if (shouldLog) {
    logInfo(`Billing field statuses (${passName}): ${JSON.stringify(addressStatuses)}`);
  }

  return addressStatuses;
}

async function waitForPaymentSurface(page) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < 30_000) {
    if (await anyVisible(page, cardNumberSelectors())) {
      await captureScreenshot(page, "payment-surface-detected");
      return;
    }

    await page.waitForTimeout(500);
  }

  await captureScreenshot(page, "payment-surface-timeout");
  throw new Error("ChatGPT checkout payment form was not detected.");
}

async function fillAnywhere(page, selectors, value, label) {
  const status = await fillOptional(page, selectors, value);
  if (status !== "filled") {
    throw new Error(`Could not fill required ${label}; status=${status}; selectors=${selectors.join(", ")}`);
  }
  logInfo(`Filled ${label}.`);
}

async function fillOptional(page, selectors, value) {
  for (const scope of [page, ...page.frames()]) {
    const status = await fillInScope(scope, selectors, value);
    if (status !== "not_found") return status;
  }
  return "not_found";
}

async function setOptional(page, selectors, values) {
  for (const scope of [page, ...page.frames()]) {
    const status = await setInScope(scope, selectors, values);
    if (status !== "not_found") return status;
  }
  return "not_found";
}

async function fillInScope(scope, selectors, value) {
  let found = false;

  for (const selector of selectors) {
    const locator = scope.locator(selector);
    const count = await locator.count().catch(() => 0);

    for (let index = 0; index < Math.min(count, 10); index += 1) {
      const candidate = locator.nth(index);

      if (!await candidate.isVisible().catch(() => false)) continue;
      found = true;

      try {
        await candidate.fill(value);
        return "filled";
      } catch {
        return "failed";
      }
    }
  }

  return found ? "failed" : "not_found";
}

async function setInScope(scope, selectors, values) {
  let found = false;

  for (const selector of selectors) {
    const locator = scope.locator(selector);
    const count = await locator.count().catch(() => 0);

    for (let index = 0; index < Math.min(count, 10); index += 1) {
      const candidate = locator.nth(index);

      if (!await candidate.isVisible().catch(() => false)) continue;
      found = true;

      const tagName = await candidate.evaluate(element => element.tagName.toLowerCase()).catch(() => "");

      try {
        if (tagName === "select") {
          await selectOne(candidate, values);
        } else {
          await candidate.fill(values[0]);
        }
        return "filled";
      } catch {
        return "failed";
      }
    }
  }

  return found ? "failed" : "not_found";
}

async function selectOne(locator, values) {
  for (const value of values) {
    for (const option of [{ value }, { label: value }]) {
      try {
        await locator.selectOption(option);
        return;
      } catch {}
    }
  }

  throw new Error(`Could not select option from values: ${values.join(", ")}`);
}

async function anyVisible(page, selectors) {
  for (const scope of [page, ...page.frames()]) {
    for (const selector of selectors) {
      const locator = scope.locator(selector);
      const count = await locator.count().catch(() => 0);

      for (let index = 0; index < Math.min(count, 10); index += 1) {
        if (await locator.nth(index).isVisible().catch(() => false)) return true;
      }
    }
  }

  return false;
}

async function submitAndWaitForOutcome(page) {
  const button = page.locator('button[aria-label="Subscribe"], button[type="submit"]');

  if (await button.count() === 0) {
    throw new Error('Subscribe button not found. Expected button[aria-label="Subscribe"] or button[type="submit"].');
  }

  const submitButton = button.first();
  const before = {
    url: page.url(),
    button: await getButtonState(submitButton),
  };

  logInfo(`Subscribe button before click: ${JSON.stringify(before.button)}`);

  if (before.button.disabled) {
    await fillBillingAddress(page, "disabled-button-recheck", { log: false });
    await page.waitForTimeout(300);
    const afterRefillButton = await getButtonState(submitButton);

    if (!afterRefillButton.disabled) {
      logInfo("Subscribe button enabled after billing recheck.");
      before.button = afterRefillButton;
    } else {
      const errors = await collectCheckoutErrors(page);
      return {
        status: errors.length > 0 ? "error" : "blocked",
        errors,
        details: {
          reason: "subscribe-button-disabled",
          button: afterRefillButton,
          instruction: "Fix visible checkout validation errors before clicking Subscribe.",
        },
      };
    }
  }

  await submitButton.scrollIntoViewIfNeeded();
  await submitButton.click();
  logInfo("Clicked Subscribe.");
  await captureScreenshot(page, "submit-clicked");

  const startedAt = Date.now();
  let sawButtonStateChange = false;
  let sawProcessing = false;
  let lastButtonState = before.button;

  while (Date.now() - startedAt < submitErrorWaitMs) {
    await page.waitForTimeout(500);

    const success = await collectSuccessState(page, before.url);
    if (success.success) {
      return {
        status: "success",
        details: success,
      };
    }

    const expired = await collectExpiredLinkState(page);
    if (expired.expired) {
      return {
        status: "error",
        errors: [{
          kind: "expired-link",
          selector: expired.selector,
          text: expired.message,
        }],
      };
    }

    const errors = await collectCheckoutErrors(page);
    if (errors.length > 0) {
      return { status: "error", errors };
    }

    const action = await collectRequiredAction(page);
    if (action.required) {
      await page.waitForTimeout(800);
      const errorsAfterActionCheck = await collectCheckoutErrors(page);
      if (errorsAfterActionCheck.length > 0) {
        return { status: "error", errors: errorsAfterActionCheck };
      }

      if (waitForManualAction) {
        logInfo(action.type === "hcaptcha"
          ? `Manual hCaptcha detected. Complete it in the browser within ${manualActionWaitMs}ms.`
          : `Manual action detected. Complete it in the browser within ${manualActionWaitMs}ms.`);

        const manualOutcome = await waitForManualActionResolution(page, before, action);
        if (manualOutcome.status !== "still-blocked") {
          return manualOutcome;
        }
      }

      return {
        status: "blocked",
        details: action,
      };
    }

    const currentUrl = page.url();
    if (currentUrl !== before.url && isSuccessUrl(currentUrl)) {
      return {
        status: "success",
        details: {
          reason: "success-url",
          beforeUrl: redactUrl(before.url),
          afterUrl: redactUrl(currentUrl),
        },
      };
    }

    lastButtonState = await getButtonState(submitButton);
    if (lastButtonState.text !== before.button.text || lastButtonState.disabled !== before.button.disabled) {
      sawButtonStateChange = true;
    }
    if (lastButtonState.disabled || /processing|loading|submitting/i.test(lastButtonState.text)) {
      sawProcessing = true;
    }
  }

  return {
    status: sawButtonStateChange || sawProcessing ? "pending" : "no-effect",
    details: {
      before: {
        ...before,
        url: redactUrl(before.url),
      },
      after: {
        url: redactUrl(page.url()),
        button: lastButtonState,
      },
      waitMs: submitErrorWaitMs,
      sawButtonStateChange,
      sawProcessing,
    },
  };
}

async function waitForManualActionResolution(page, before, initialAction) {
  const startedAt = Date.now();
  let lastAction = initialAction;

  while (Date.now() - startedAt < manualActionWaitMs) {
    await page.waitForTimeout(1000);

    const errors = await collectCheckoutErrors(page);
    if (errors.length > 0) {
      return { status: "error", errors };
    }

    const action = await collectRequiredAction(page);
    lastAction = action.required ? action : lastAction;

    if (action.required) {
      continue;
    }

    const success = await collectSuccessState(page, before.url);
    if (success.success) {
      return {
        status: "success",
        details: success,
      };
    }

    const expired = await collectExpiredLinkState(page);
    if (expired.expired) {
      return {
        status: "error",
        errors: [{
          kind: "expired-link",
          selector: expired.selector,
          text: expired.message,
        }],
      };
    }

    const currentUrl = page.url();
    if (currentUrl !== before.url && isSuccessUrl(currentUrl)) {
      return {
        status: "success",
        details: {
          reason: "success-url",
          beforeUrl: redactUrl(before.url),
          afterUrl: redactUrl(currentUrl),
        },
      };
    }

    return {
      status: "pending",
      details: {
        previousAction: initialAction,
        url: redactUrl(currentUrl),
      },
    };
  }

  return {
    status: "still-blocked",
    details: {
      ...lastAction,
      waitMs: manualActionWaitMs,
    },
  };
}

async function getButtonState(locator) {
  return await locator.evaluate(button => ({
    text: (button.innerText || button.textContent || "").replace(/\s+/g, " ").trim(),
    disabled: Boolean(button.disabled || button.getAttribute("aria-disabled") === "true"),
    visible: Boolean(button.offsetWidth || button.offsetHeight || button.getClientRects().length),
  })).catch(error => ({
    text: "",
    disabled: false,
    visible: false,
    error: error.message,
  }));
}

async function collectSuccessState(page, beforeUrl) {
  const currentUrl = page.url();
  if (currentUrl !== beforeUrl && isSuccessUrl(currentUrl)) {
    return {
      success: true,
      reason: "success-url",
      beforeUrl: redactUrl(beforeUrl),
      afterUrl: redactUrl(currentUrl),
    };
  }

  const completedText = await findVisibleText(page, [
    "您已全部完成",
    "You're all done here",
    "You're all done",
  ]);

  if (completedText.found) {
    return {
      success: true,
      reason: "completion-text",
      text: completedText.text,
      selector: completedText.selector,
      frameIndex: completedText.frameIndex,
      url: redactUrl(currentUrl),
    };
  }

  return { success: false };
}

async function collectExpiredLinkState(page) {
  const expiredText = await findVisibleText(page, [
    "该链接已过期。这意味着您的付款已被处理，或您的会话已过期。",
    "Expired link",
    "Something went wrong",
  ]);

  if (!expiredText.found) return { expired: false };

  const messageMap = new Map([
    ["该链接已过期。这意味着您的付款已被处理，或您的会话已过期。", "支付链接已过期"],
    ["Expired link", "支付链接已过期"],
    ["Something went wrong", "您输入的支付链接错误"],
  ]);

  return {
    expired: true,
    message: messageMap.get(expiredText.text) || expiredText.text,
    selector: expiredText.selector,
    frameIndex: expiredText.frameIndex,
  };
}

async function findVisibleText(page, texts) {
  for (const [frameIndex, frame] of page.frames().entries()) {
    const result = await frame.evaluate(searchTexts => {
      function normalizeSpace(value) {
        return String(value || "").replace(/\s+/g, " ").trim();
      }

      function cssEscape(value) {
        if (globalThis.CSS?.escape) return CSS.escape(value);
        return String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`);
      }

      function cssString(value) {
        return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      }

      function textOf(element) {
        return normalizeSpace(element.innerText || element.textContent || "");
      }

      function isVisible(element) {
        if (!(element instanceof Element)) return false;
        if (element.closest('[aria-hidden="true"]')) return false;

        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }

        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function selectorFor(element) {
        if (!(element instanceof Element)) return "";
        if (element.id) return `#${cssEscape(element.id)}`;

        for (const attr of ["data-testid", "data-test", "data-qa", "aria-label", "role"]) {
          const value = element.getAttribute(attr);
          if (value) return `${element.tagName.toLowerCase()}[${attr}="${cssString(value)}"]`;
        }

        const parts = [];
        let current = element;
        while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement && parts.length < 7) {
          const siblings = Array.from(current.parentElement?.children || []).filter(sibling => sibling.tagName === current.tagName);
          const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
          parts.unshift(`${current.tagName.toLowerCase()}${nth}`);
          current = current.parentElement;
        }

        return parts.join(" > ");
      }

      const normalizedTexts = searchTexts.map(normalizeSpace).filter(Boolean);
      for (const element of document.querySelectorAll("body *")) {
        if (!isVisible(element)) continue;

        const text = textOf(element);
        if (!text) continue;

        const matched = normalizedTexts.find(candidate => text.includes(candidate));
        if (!matched) continue;

        return {
          found: true,
          text: matched,
          selector: selectorFor(element),
        };
      }

      return { found: false };
    }, texts).catch(() => ({ found: false }));

    if (result.found) {
      return {
        ...result,
        frameIndex,
      };
    }
  }

  return { found: false };
}

async function collectCheckoutErrors(page) {
  const errors = [];

  for (const [frameIndex, frame] of page.frames().entries()) {
    const frameErrors = await frame.evaluate(() => {
      const results = [];

      function cssEscape(value) {
        if (globalThis.CSS?.escape) return CSS.escape(value);
        return String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`);
      }

      function cssString(value) {
        return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      }

      function textOf(element) {
        return (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
      }

      function isVisible(element) {
        if (!(element instanceof Element)) return false;
        if (element.closest('[aria-hidden="true"]')) return false;

        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }

        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function selectorFor(element) {
        if (!(element instanceof Element)) return "";
        if (element.id) return `#${cssEscape(element.id)}`;

        for (const attr of ["data-testid", "data-test", "data-qa", "name", "autocomplete", "aria-label", "role"]) {
          const value = element.getAttribute(attr);
          if (value) return `${element.tagName.toLowerCase()}[${attr}="${cssString(value)}"]`;
        }

        const parts = [];
        let current = element;
        while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement && parts.length < 7) {
          const siblings = Array.from(current.parentElement?.children || []).filter(sibling => sibling.tagName === current.tagName);
          const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
          parts.unshift(`${current.tagName.toLowerCase()}${nth}`);
          current = current.parentElement;
        }
        return parts.join(" > ");
      }

      function labelFor(field) {
        if (field.id) {
          const label = document.querySelector(`label[for="${cssEscape(field.id)}"]`);
          const labelText = label ? textOf(label) : "";
          if (labelText) return labelText;
        }

        const parentLabel = field.closest("label");
        return parentLabel ? textOf(parentLabel) : "";
      }

      function describedByTexts(field) {
        return (field.getAttribute("aria-describedby") || "")
          .split(/\s+/)
          .filter(Boolean)
          .map(id => document.getElementById(id))
          .filter(Boolean)
          .map(element => ({
            selector: selectorFor(element),
            text: textOf(element),
            visible: isVisible(element),
          }))
          .filter(item => item.text && item.visible && looksLikeError(item.text));
      }

      function looksLikeError(text) {
        return /declin|failed|error|invalid|incorrect|unable|try another|try again|could not|cannot|can't|problem|required|incomplete|something went wrong|known test card|live mode|expired link|payment (?:failed|error|declined|problem|unable)|card (?:declined|invalid|incorrect|expired|unsupported)|insufficient funds|资金不足|資金不足|卡异常|绑定异常|链接已过期|支付链接已过期|必填|无法|失败|错误|异常/i.test(text);
      }

      for (const field of document.querySelectorAll('input[aria-invalid="true"], select[aria-invalid="true"], textarea[aria-invalid="true"]')) {
        if (!isVisible(field)) continue;

        const messages = describedByTexts(field);
        results.push({
          kind: "invalid-field",
          selector: selectorFor(field),
          fieldSelector: selectorFor(field),
          label: labelFor(field),
          ariaDescribedBy: field.getAttribute("aria-describedby") || "",
          text: messages.map(message => message.text).join(" | "),
          messageSelectors: messages.map(message => message.selector),
        });
      }

      const explicitErrorSelectors = [
        "p.ConfirmPaymentButton-Error",
        "span.FieldError > span[aria-hidden='false']",
        'p.p-FieldError.Error[role="alert"]',
      ];

      for (const selector of explicitErrorSelectors) {
        for (const element of document.querySelectorAll(selector)) {
          if (!isVisible(element)) continue;

          const text = textOf(element);
          if (!text) continue;

          results.push({
            kind: "payment-error",
            selector: selectorFor(element),
            text,
          });
        }
      }

      const errorSelectors = [
        '[role="alert"]',
        '[role="status"]',
        '[aria-live="assertive"]',
        '[aria-live="polite"]',
        '[data-testid*="error" i]',
        '[data-test*="error" i]',
        '[data-qa*="error" i]',
        '[data-testid*="alert" i]',
        '[data-testid*="banner" i]',
        '[id*="error" i]',
        '[class*="error" i]',
        '[class*="invalid" i]',
        '[class*="danger" i]',
      ];

      for (const selector of errorSelectors) {
        for (const element of document.querySelectorAll(selector)) {
          if (!isVisible(element)) continue;

          const text = textOf(element);
          if (!text || !looksLikeError(text)) continue;

          results.push({
            kind: "error-container",
            selector: selectorFor(element),
            text,
          });
        }
      }

      const seenTexts = new Set(results.map(item => item.text).filter(Boolean));
      for (const element of document.querySelectorAll("body *")) {
        if (!isVisible(element)) continue;

        const text = textOf(element);
        if (!text || text.length < 4 || text.length > 500 || seenTexts.has(text)) continue;
        if (!looksLikeError(text)) continue;

        const visibleChildText = Array.from(element.children || [])
          .filter(isVisible)
          .map(textOf)
          .filter(Boolean)
          .join(" ");
        if (visibleChildText && visibleChildText.length >= text.length) continue;

        seenTexts.add(text);
        results.push({
          kind: "visible-error-text",
          selector: selectorFor(element),
          text,
        });
      }

      return results;
    }).catch(() => []);

    for (const error of frameErrors) {
      errors.push({
        frameIndex,
        frameTitle: await frame.title().catch(() => ""),
        frameUrl: redactFrameUrl(frame.url()),
        ...error,
        text: redactUrl(error.text || ""),
      });
    }
  }

  return dedupeErrors(errors);
}

async function collectRequiredAction(page) {
  const selectors = [];
  const texts = [];
  let hasHcaptcha = false;
  let hasInteractiveChallenge = false;

  for (const [frameIndex, frame] of page.frames().entries()) {
    const frameActions = await frame.evaluate(() => {
      function textOf(element) {
        return (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
      }

      function isVisible(element) {
        if (!(element instanceof Element)) return false;
        if (element.closest('[aria-hidden="true"]')) return false;

        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }

        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      function selectorFor(element) {
        return element.id
          ? `#${element.id}`
          : `${element.tagName.toLowerCase()}${element.getAttribute("aria-label") ? `[aria-label="${element.getAttribute("aria-label")}"]` : ""}`;
      }

      function challengeTextVisible() {
        const text = textOf(document.body || document.documentElement);
        return /hcaptcha|captcha|verify you are human|verify answers|select all|please verify|one more step|challenge/i.test(text);
      }

      const challengeSelectors = [
        '[aria-label="Verify Answers"]',
        '[title="Verify Answers"]',
        '[aria-label*="hcaptcha" i]',
        '[title*="hcaptcha" i]',
        '[aria-label*="captcha" i]',
        '[title*="captcha" i]',
        'button[aria-label*="verify" i]',
        'input[type="checkbox"][aria-label*="human" i]',
      ];

      const hasChallengeText = challengeTextVisible();
      const actions = Array.from(document.querySelectorAll(challengeSelectors.join(",")))
        .filter(isVisible)
        .filter(element => element.tagName.toLowerCase() !== "iframe" || hasChallengeText)
        .map(element => ({
          selector: selectorFor(element),
          kind: /hcaptcha|captcha|verify answers/i.test(element.getAttribute("src") || element.getAttribute("title") || element.getAttribute("aria-label") || "") ? "hcaptcha" : "manual_verification",
          interactive: true,
          text: textOf(element),
        }));

      for (const iframe of document.querySelectorAll('iframe[src*="hcaptcha" i], iframe[title*="hcaptcha" i]')) {
        if (!isVisible(iframe)) continue;
        const title = iframe.getAttribute("title") || "";
        const src = iframe.getAttribute("src") || "";
        const looksLikePassiveFrame = /checkbox|anchor/i.test(title + " " + src) && !hasChallengeText;
        if (looksLikePassiveFrame) continue;
        actions.push({
          selector: selectorFor(iframe),
          kind: "hcaptcha",
          interactive: hasChallengeText,
          text: title || textOf(iframe),
        });
      }

      return actions;
    }).catch(() => []);

    for (const item of frameActions) {
      selectors.push({ frameIndex, selector: item.selector });
      if (item.kind === "hcaptcha") hasHcaptcha = true;
      if (item.interactive) hasInteractiveChallenge = true;
      if (item.text) texts.push(item.text);
    }
  }

  return {
    required: selectors.length > 0 && (hasInteractiveChallenge || texts.some(text => /hcaptcha|captcha|verify|challenge|one more step/i.test(text))),
    type: selectors.length > 0 ? (hasHcaptcha ? "hcaptcha" : "manual_verification") : null,
    selectors,
    texts: [...new Set(texts)],
    instruction: hasHcaptcha
      ? "Complete the hCaptcha challenge manually in the opened browser."
      : "Complete the verification step manually in the opened browser.",
  };
}

function dedupeErrors(errors) {
  const seen = new Set();
  const deduped = [];

  for (const error of errors) {
    const key = JSON.stringify([error.frameIndex, error.selector, error.fieldSelector, error.text]);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(error);
  }

  return deduped;
}

function cardNumberSelectors() {
  return [
    "#payment-numberInput",
    'input[name="number"]',
    'input[name="cardnumber"]',
    'input[name="cardNumber"]',
    'input[autocomplete="cc-number"]',
    'input[aria-label*="card number" i]',
    'input[placeholder*="1234" i]',
  ];
}

function expirySelectors() {
  return [
    "#payment-expiryInput",
    'input[name="expiry"]',
    'input[name="exp-date"]',
    'input[name="cardExpiry"]',
    'input[autocomplete="cc-exp"]',
    'input[id*="exp" i]',
    'input[aria-label*="exp" i]',
    'input[placeholder*="MM" i]',
  ];
}

function cvcSelectors() {
  return [
    "#payment-cvcInput",
    'input[name="cvc"]',
    'input[name="cvv"]',
    'input[name="cardCvc"]',
    'input[autocomplete="cc-csc"]',
    'input[id*="cvc" i]',
    'input[id*="cvv" i]',
    'input[aria-label*="cvc" i]',
    'input[aria-label*="security code" i]',
    'input[placeholder*="CVC" i]',
    'input[placeholder*="CVV" i]',
  ];
}

function nameSelectors() {
  return [
    "#billingAddress-nameInput",
    'input[autocomplete="billing name"]',
    'input[name="name"]',
    'input[name="cardholderName"]',
    'input[name="cardholder-name"]',
    'input[name="billing_details[name]"]',
    'input[autocomplete="cc-name"]',
    'input[id*="name" i]',
  ];
}

function addressLine1Selectors() {
  return [
    'input[name="billing_details[address][line1]"]',
    'input[name="addressLine1"]',
    'input[name="address-line1"]',
    "#billingAddress-addressLine1Input",
    'input[autocomplete="address-line1"]',
    'input[autocomplete="billing address-line1"]',
    'input[id*="line1" i]',
    'input[placeholder*="address" i]',
  ];
}

function addressLine2Selectors() {
  return [
    'input[name="billing_details[address][line2]"]',
    'input[name="addressLine2"]',
    'input[name="address-line2"]',
    "#billingAddress-addressLine2Input",
    'input[autocomplete="address-line2"]',
    'input[autocomplete="billing address-line2"]',
    'input[id*="line2" i]',
  ];
}

function citySelectors() {
  return [
    'input[name="billing_details[address][city]"]',
    'input[name="city"]',
    'input[name="locality"]',
    "#billingAddress-localityInput",
    'input[autocomplete="address-level2"]',
    'input[autocomplete="billing address-level2"]',
    'input[id*="city" i]',
    'input[id*="locality" i]',
  ];
}

function stateSelectors() {
  return [
    'input[name="billing_details[address][state]"]',
    'select[name="billing_details[address][state]"]',
    'input[name="state"]',
    'select[name="state"]',
    'input[name="administrativeArea"]',
    'select[name="administrativeArea"]',
    "#billingAddress-administrativeAreaInput",
    'input[autocomplete="address-level1"]',
    'select[autocomplete="address-level1"]',
    'input[autocomplete="billing address-level1"]',
    'select[autocomplete="billing address-level1"]',
    'input[id*="state" i]',
    'select[id*="state" i]',
  ];
}

function postalSelectors() {
  return [
    'input[name="billing_details[address][postal_code]"]',
    'input[name="postalCode"]',
    'input[name="postal"]',
    'input[name="zip"]',
    'input[name="zipcode"]',
    "#billingAddress-postalCodeInput",
    'input[autocomplete="postal-code"]',
    'input[autocomplete="billing postal-code"]',
    'input[id*="postal" i]',
    'input[id*="zip" i]',
  ];
}

function countrySelectors() {
  return [
    'select[name="billing_details[address][country]"]',
    'select[name="country"]',
    "#billingAddress-countryInput",
    'select[autocomplete="country"]',
    'select[autocomplete="billing country"]',
    'select[id*="country" i]',
  ];
}

function countryValues(country) {
  const upper = country.toUpperCase();
  const names = {
    US: "United States",
    PH: "Philippines",
    EG: "Egypt",
    CN: "China",
  };

  return [upper, names[upper]].filter(Boolean);
}

async function captureScreenshot(page, label) {
  if (!screenshotsEnabled || !page) return;

  mkdirSync(screenshotsDir, { recursive: true });

  const filename = `${String(++screenshotIndex).padStart(2, "0")}-${safePathPart(label)}.png`;
  const path = join(screenshotsDir, filename);

  try {
    await page.screenshot({ path, fullPage: true, timeout: 15_000 });
    logInfo(`Screenshot saved: ${path}`);
  } catch (error) {
    logWarn(`Screenshot failed (${label}): ${error.message}`);
  }
}
