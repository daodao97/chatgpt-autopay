import { chromium } from "playwright";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  cleanupCdpContext,
  createAutomationContext,
  ensureBlankPage,
  maximizePageWindow,
} from "./lib/cdp.js";
import { loadEnvFile } from "./lib/env.js";
import { redact, redactObject } from "./lib/redact.js";
import { extractAccessToken, extractCookieExpires, extractSessionToken } from "./lib/session.js";
import { runHostedCheckoutOnPage } from "./hosted-checkout.js";
import { runChatgptCheckout } from "./custom-checkout.js";

loadEnvFile(".env");

const host = process.env.DASHBOARD_HOST || "127.0.0.1";
const port = Number.parseInt(process.env.DASHBOARD_PORT || "3000", 10);
const cloakManagerUrl = (process.env.CLOAK_MANAGER_URL || "http://127.0.0.1:8180").replace(/\/+$/, "");
const defaultCdpUrl = process.env.CDP_URL || (process.env.PROFILE_ID ? `${cloakManagerUrl}/api/profiles/${process.env.PROFILE_ID}/cdp` : "");
const jobs = new Map();

const baseHeaders = {
  accept: "*/*",
  "accept-language": "en-US,en;q=0.9",
  "content-type": "application/json",
  origin: "https://chatgpt.com",
  referer: "https://chatgpt.com/",
  "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
};

const currencyMap = {
  US: "USD",
  PH: "PHP",
  VN: "VND",
  TH: "THB",
  ID: "IDR",
  AR: "ARS",
  MY: "MYR",
  SG: "SGD",
  GB: "GBP",
  CA: "CAD",
  AU: "AUD",
  JP: "JPY",
  KR: "KRW",
  IN: "INR",
  EG: "EGP",
};

const openaiConfig = {
  authUrl: "https://auth.openai.com/oauth/token",
  clientId: "app_LlGpXReQgckcGGUo2JrYvtJK",
  redirectUri: "com.openai.chat://auth0.openai.com/ios/com.openai.chat/callback",
  apiBase: "https://chatgpt.com/backend-api",
};

const paymentStrategy = {
  plus: { country: "PH", currency: "PHP", label: "菲律宾 Plus", amount: "PHP 982.14", usd: "$15.96" },
  "5x": { country: "EG", currency: "EGP", label: "埃及 5x", amount: "EGP 4,736.84", usd: "$88.33" },
  prolite: { country: "EG", currency: "EGP", label: "埃及 5x", amount: "EGP 4,736.84", usd: "$88.33" },
  "20x": { country: "PH", currency: "PHP", label: "菲律宾 20x", amount: "PHP 8,919.64", usd: "$144.92" },
  pro: { country: "PH", currency: "PHP", label: "菲律宾 20x", amount: "PHP 8,919.64", usd: "$144.92" },
  go: { country: "IN", currency: "INR", label: "印度 Go", amount: "", usd: "" },
  team: { country: "US", currency: "USD", label: "美国 Team", amount: "", usd: "" },
};

const skuPresets = {
  "5x": { planName: "chatgptprolite", billingDetails: { country: paymentStrategy["5x"].country, currency: paymentStrategy["5x"].currency } },
  prolite: { planName: "chatgptprolite", billingDetails: { country: paymentStrategy.prolite.country, currency: paymentStrategy.prolite.currency } },
  plus: { planName: "chatgptplusplan", billingDetails: { country: paymentStrategy.plus.country, currency: paymentStrategy.plus.currency } },
  pro: { planName: "chatgptpro", billingDetails: { country: paymentStrategy.pro.country, currency: paymentStrategy.pro.currency } },
  "20x": { planName: "chatgptpro", billingDetails: { country: paymentStrategy["20x"].country, currency: paymentStrategy["20x"].currency } },
  go: { planName: "chatgptgoplan", billingDetails: { country: paymentStrategy.go.country, currency: paymentStrategy.go.currency } },
};

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);

    if (req.method === "GET" && url.pathname === "/") {
      return sendHtml(res, pageHtml());
    }

    if (req.method === "POST" && url.pathname === "/api/run") {
      if (hasActiveJob()) {
        return sendJson(res, { error: "Another job is already running." }, 409);
      }
      const input = await readJson(req);
      const job = createJob(input);
      runJob(job).catch(error => failJob(job, error));
      return sendJson(res, { jobId: job.id });
    }

    if (req.method === "POST" && url.pathname === "/api/cdp-status") {
      const input = await readJson(req);
      const status = await checkCdpStatus(String(input?.cdpUrl || "").trim() || defaultCdpUrl);
      return sendJson(res, status, status.ok ? 200 : 503);
    }

    if (req.method === "GET" && url.pathname === "/api/profiles") {
      const profiles = await fetchCloakProfiles();
      return sendJson(res, profiles, profiles.ok ? 200 : 502);
    }

    if (req.method === "POST" && url.pathname === "/api/account/refresh") {
      const result = await refreshAccessToken(await readJson(req));
      return sendJson(res, result, result.success ? 200 : result.status || 400);
    }

    if (req.method === "POST" && url.pathname === "/api/account/generate") {
      const result = await generatePaymentLink(await readJson(req));
      return sendJson(res, result, result.success ? 200 : result.status || 400);
    }

    const accountMatch = url.pathname.match(/^\/api\/account\/(status|invoices|cancel|renew|debug|probe)$/);
    if (req.method === "POST" && accountMatch) {
      const result = await accountAction(accountMatch[1], await readJson(req));
      return sendJson(res, result, result.success ? 200 : result.status || 400);
    }

    const eventsMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/events$/);
    if (req.method === "GET" && eventsMatch) {
      return attachEvents(res, eventsMatch[1]);
    }

    const cancelMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelMatch) {
      return cancelJob(res, cancelMatch[1]);
    }

    sendText(res, "Not found", 404);
  } catch (error) {
    sendJson(res, { error: error.message }, 500);
  }
});

server.listen(port, host, () => {
  console.log(`Dashboard: http://${host}:${port}`);
});

function createJob(input) {
  const id = randomUUID();
  const dir = join("artifacts", "jobs", id);
  mkdirSync(dir, { recursive: true });

  const job = {
    id,
    dir,
    input: normalizeInput(input),
    logs: [],
    clients: new Set(),
    status: "queued",
  };
  jobs.set(id, job);
  push(job, "status", `Job queued: ${id}`);
  return job;
}

function hasActiveJob() {
  return [...jobs.values()].some(job => ["queued", "running"].includes(job.status));
}

async function runJob(job) {
  const requestedCdpUrl = job.input.cdpUrl || defaultCdpUrl;
  if (!requestedCdpUrl) throw new Error("CDP_URL is required. Fill it in the page or add it to .env.");

  job.status = "running";
  push(job, "status", "Job started.");

  const jobCdpUrl = await resolveReachableCdpUrl(requestedCdpUrl);
  if (jobCdpUrl !== requestedCdpUrl) {
    push(job, "status", `CDP_URL resolved for container network: ${redact(jobCdpUrl)}`);
  }
  push(job, "status", `Browser context mode: ${job.input.useIsolatedContext ? "isolated per task" : "default shared context"}.`);

  const session = parseSessionInput(job.input.sessionText);
  const sessionPath = join(job.dir, "session.json");
  writeFileSync(sessionPath, JSON.stringify(session, null, 2));
  push(job, "status", `Session saved: ${sessionPath}`);

  const strategy = paymentStrategy[job.input.sku] || paymentStrategy.plus;
  push(job, "status", `Payment strategy: ${describePaymentStrategy(strategy)}.`);

  if (isProlite(job.input.sku)) {
    push(job, "status", "Route: chatgptprolite uses custom checkout flow; TARGET_URL will not be generated.");
    await runChatgptCheckout(buildAutomationRequest(job, jobCdpUrl, {
      sku: "prolite",
    }), event => {
      push(job, event.type || "status", event.message);
    });
    finishJob(job, "completed");
    return;
  }

  push(job, "status", `Route: ${job.input.sku} uses hosted checkout flow in the same tab.`);
  await runHostedCheckoutInSameTab(job, session, jobCdpUrl);
  finishJob(job, "completed");
}

function normalizeInput(input) {
  const sku = String(input?.sku || "plus").toLowerCase();
  if (!skuPresets[sku]) throw new Error(`Unsupported SKU: ${sku}`);

  return {
    sessionText: String(input?.sessionText || "").trim(),
    cdpUrl: String(input?.cdpUrl || "").trim(),
    sku,
    submitPayment: Boolean(input?.submitPayment),
    waitForManualAction: input?.waitForManualAction !== false,
    useIsolatedContext: input?.useIsolatedContext !== false,
    closePagesOnFinish: input?.closePagesOnFinish !== false,
    card: {
      number: String(input?.card?.number || "").trim(),
      expiry: String(input?.card?.expiry || "").trim(),
      cvc: String(input?.card?.cvc || "").trim(),
      name: String(input?.card?.name || "Test User").trim(),
    },
    address: {
      country: String(input?.address?.country || "US").trim().toUpperCase(),
      line1: String(input?.address?.line1 || "123 Main St").trim(),
      line2: String(input?.address?.line2 || "").trim(),
      city: String(input?.address?.city || "San Francisco").trim(),
      state: String(input?.address?.state || "CA").trim(),
      postalCode: String(input?.address?.postalCode || "94105").trim(),
    },
  };
}

function buildChildEnv(job, sessionPath, extra = {}) {
  return {
    ...process.env,
    ...extra,
    CDP_URL: job.input.cdpUrl || defaultCdpUrl,
    SESSION_JSON: sessionPath,
    SKU: job.input.sku,
    SUBMIT_PAYMENT: job.input.submitPayment ? "true" : "false",
    WAIT_FOR_MANUAL_ACTION: job.input.waitForManualAction ? "true" : "false",
    USE_ISOLATED_CONTEXT: job.input.useIsolatedContext ? "true" : "false",
    CLOSE_PAGES_ON_FINISH: job.input.closePagesOnFinish ? "true" : "false",
    MOCK_CARD_NUMBER: job.input.card.number,
    MOCK_CARD_EXPIRY: job.input.card.expiry,
    MOCK_CARD_CVC: job.input.card.cvc,
    MOCK_CARDHOLDER_NAME: job.input.card.name,
    MOCK_BILLING_COUNTRY: job.input.address.country,
    MOCK_BILLING_ADDRESS_LINE1: job.input.address.line1,
    MOCK_BILLING_ADDRESS_LINE2: job.input.address.line2,
    MOCK_BILLING_CITY: job.input.address.city,
    MOCK_BILLING_STATE: job.input.address.state,
    MOCK_BILLING_POSTAL_CODE: job.input.address.postalCode,
    SCREENSHOT_DIR: join(job.dir, "screenshots"),
  };
}

function buildAutomationRequest(job, cdpUrl, extra = {}) {
  return {
    ...extra,
    cdpUrl,
    sku: job.input.sku,
    submitPayment: job.input.submitPayment,
    waitForManualAction: job.input.waitForManualAction,
    useIsolatedContext: job.input.useIsolatedContext,
    closePagesOnFinish: job.input.closePagesOnFinish,
    session: parseSessionInput(job.input.sessionText),
    screenshotDir: join(job.dir, "screenshots"),
    card: job.input.card,
    address: job.input.address,
  };
}

async function runHostedCheckoutInSameTab(job, session, jobCdpUrl) {
  const preset = skuPresets[job.input.sku];
  const fallbackAccessToken = extractAccessToken(session);
  const browser = await chromium.connectOverCDP(jobCdpUrl);
  let activeContext = null;
  let activePage = null;
  let isolatedContext = false;

  try {
    const contextState = await createAutomationContext(browser, job.input.useIsolatedContext, jobEmitter(job));
    const context = contextState.context;
    isolatedContext = contextState.isolated;
    activeContext = context;
    const page = context.pages().find(item => item.url().startsWith("https://chatgpt.com")) || await context.newPage();
    activePage = page;
    await maximizePageWindow(page, jobEmitter(job));
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded", timeout: 60_000 });
    await maybeInjectSessionCookie(context, page, session, job);

    push(job, "status", `Creating hosted checkout for ${preset.planName} (${preset.billingDetails.country}/${preset.billingDetails.currency}).`);
    const targetUrl = await createHostedCheckoutUrlInPage(page, preset, fallbackAccessToken);
    push(job, "status", `Generated TARGET_URL: ${redact(targetUrl)}`);
    push(job, "status", "Opening hosted checkout in the same tab.");

    await runHostedCheckoutOnPage(page, buildAutomationRequest(job, jobCdpUrl, { targetUrl }), event => {
      push(job, event.type || "status", event.message);
    });
  } finally {
    await cleanupCdpContext(browser, activeContext, activePage, {
      isolatedContext,
      closePagesOnFinish: job.input.closePagesOnFinish,
      emit: jobEmitter(job),
    });
    if (typeof browser.disconnect === "function") await browser.disconnect();
  }
}

async function createHostedCheckoutUrlInPage(page, preset, fallbackAccessToken) {
  const payload = {
    entry_point: process.env.ENTRY_POINT || "all_plans_pricing_modal",
    plan_name: preset.planName,
    billing_details: preset.billingDetails,
    checkout_ui_mode: "hosted",
  };

  const result = await page.evaluate(async ({ payload, fallbackAccessToken }) => {
    const sessionResponse = await fetch("/api/auth/session");
    const sessionData = await sessionResponse.json().catch(() => ({}));
    const accessToken = sessionData.accessToken || fallbackAccessToken;

    if (!accessToken) {
      return { ok: false, status: sessionResponse.status, data: { message: "Unable to read accessToken from /api/auth/session" } };
    }

    const response = await fetch("/backend-api/payments/checkout", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(async () => ({ message: await response.text().catch(() => "") }));
    return { ok: response.ok, status: response.status, data };
  }, { payload, fallbackAccessToken });

  if (!result.ok) {
    throw new Error(`Hosted checkout request failed: ${result.status} ${JSON.stringify(redactObject(result.data))}`);
  }

  const hostedUrl = extractHostedCheckoutUrl(result.data);
  if (!hostedUrl) {
    throw new Error(`Hosted checkout URL not found in response keys: ${Object.keys(result.data || {}).join(", ")}`);
  }

  return hostedUrl;
}

function extractHostedCheckoutUrl(data) {
  if (!data || typeof data !== "object") return "";
  const candidates = [
    data.url,
    data.checkout_url,
    data.checkoutUrl,
    data.hosted_checkout_url,
    data.hostedCheckoutUrl,
    data.redirect_url,
    data.redirectUrl,
    data.payment_url,
    data.paymentUrl,
  ].filter(value => typeof value === "string" && /^https?:\/\//.test(value));

  if (candidates[0]) return candidates[0];

  const sessionId = typeof data.checkout_session_id === "string" ? data.checkout_session_id : "";
  if (sessionId.startsWith("cs_")) return `https://pay.openai.com/c/pay/${sessionId}`;
  return "";
}

async function maybeInjectSessionCookie(context, page, session, job) {
  const sessionToken = extractSessionToken(session);
  if (!sessionToken) return false;

  const existing = await context.cookies("https://chatgpt.com").then(cookies => cookies.find(cookie => cookie.name === "__Secure-next-auth.session-token")).catch(() => null);
  if (existing) {
    push(job, "status", "ChatGPT session cookie already exists in browser context.");
    return true;
  }

  const expires = extractCookieExpires(session);
  const attempts = [
    async () => context.addCookies([{ name: "__Secure-next-auth.session-token", value: sessionToken, url: "https://chatgpt.com", expires, httpOnly: true, secure: true, sameSite: "Lax" }]),
    async () => context.addCookies([{ name: "__Secure-next-auth.session-token", value: sessionToken, domain: ".chatgpt.com", path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" }]),
    async () => {
      const client = await context.newCDPSession(page);
      try {
        await client.send("Network.enable");
        await client.send("Network.setCookie", { name: "__Secure-next-auth.session-token", value: sessionToken, domain: ".chatgpt.com", path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax", url: "https://chatgpt.com" });
      } finally {
        await client.detach().catch(() => {});
      }
    },
    async () => page.evaluate(({ sessionToken, expires }) => {
      document.cookie = [
        `__Secure-next-auth.session-token=${encodeURIComponent(sessionToken)}`,
        `expires=${new Date(expires * 1000).toUTCString()}`,
        "path=/",
        "domain=.chatgpt.com",
        "Secure",
        "SameSite=Lax",
      ].join("; ");
    }, { sessionToken, expires }),
  ];

  let lastError = null;
  for (const attempt of attempts) {
    try {
      await attempt();
      push(job, "status", "ChatGPT session cookie injection attempted.");
      return true;
    } catch (error) {
      lastError = error;
    }
  }

  push(job, "warn", `Session cookie injection skipped: ${lastError?.message || "unknown error"}`);
  return false;
}

async function checkCdpStatus(cdpUrl) {
  if (!cdpUrl) {
    return { ok: false, error: "CDP_URL is empty." };
  }

  let browser = null;
  let resolvedCdpUrl = cdpUrl;
  try {
    resolvedCdpUrl = await resolveReachableCdpUrl(cdpUrl);
    browser = await chromium.connectOverCDP(resolvedCdpUrl, { timeout: 10_000 });
    const context = browser.contexts()[0] || await browser.newContext({ viewport: null });
    await ensureBlankPage(context);
    const contexts = browser.contexts();
    const pages = contexts.flatMap((context, contextIndex) => context.pages().map(page => ({
      contextIndex,
      url: redact(page.url()),
    })));

    return {
      ok: true,
      contextCount: contexts.length,
      pageCount: pages.length,
      cdpUrl,
      resolvedCdpUrl,
      pages: pages.slice(0, 12),
    };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    if (browser && typeof browser.disconnect === "function") {
      await browser.disconnect();
    }
  }
}

async function resolveReachableCdpUrl(cdpUrl) {
  const errors = [];
  for (const candidate of await cdpUrlCandidates(cdpUrl)) {
    let browser = null;
    try {
      browser = await chromium.connectOverCDP(candidate, { timeout: 5_000 });
      return candidate;
    } catch (error) {
      errors.push(`${redact(candidate)}: ${error.message.split("\n")[0]}`);
    } finally {
      if (browser && typeof browser.disconnect === "function") {
        await browser.disconnect();
      }
    }
  }

  throw new Error(`CDP unavailable. Tried: ${errors.join(" | ")}`);
}

async function cdpUrlCandidates(cdpUrl) {
  const candidates = [];
  const add = value => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };

  add(cdpUrl);

  try {
    const url = new URL(cdpUrl);
    if (["localhost", "127.0.0.1", "manager"].includes(url.hostname) && url.port === "8180") {
      const managerUrl = new URL(cdpUrl);
      managerUrl.hostname = "manager";
      managerUrl.port = "8080";
      add(managerUrl.toString());
    }

    if (["host.docker.internal", "host.orb.internal"].includes(url.hostname)) {
      const { address } = await lookup(url.hostname);
      const ipUrl = new URL(cdpUrl);
      ipUrl.hostname = address;
      add(ipUrl.toString());
    }
  } catch {}

  return candidates;
}

async function fetchCloakProfiles() {
  const profilesUrl = `${cloakManagerUrl}/api/profiles`;
  const candidateUrls = managerProfilesUrlCandidates(profilesUrl);
  const errors = [];

  for (const url of candidateUrls) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!response.ok) {
        errors.push(`${redact(url)}: HTTP ${response.status}`);
        continue;
      }

      const data = await response.json();
      const profiles = Array.isArray(data) ? data : Array.isArray(data?.profiles) ? data.profiles : [];
      return {
        ok: true,
        managerUrl: cloakManagerUrl,
        resolvedManagerUrl: url.replace(/\/api\/profiles$/, ""),
        profiles: profiles.map(profile => normalizeProfile(profile)).filter(Boolean),
      };
    } catch (error) {
      errors.push(`${redact(url)}: ${error.message}`);
    }
  }

  return {
    ok: false,
    managerUrl: cloakManagerUrl,
    error: `Unable to load profiles. Tried: ${errors.join(" | ")}`,
    profiles: [],
  };
}

function managerProfilesUrlCandidates(urlValue) {
  const candidates = [];
  const add = value => {
    if (value && !candidates.includes(value)) candidates.push(value);
  };

  add(urlValue);

  try {
    const url = new URL(urlValue);
    if (["localhost", "127.0.0.1", "manager"].includes(url.hostname) && url.port === "8180") {
      const managerUrl = new URL(urlValue);
      managerUrl.hostname = "manager";
      managerUrl.port = "8080";
      add(managerUrl.toString());
    }
  } catch {}

  return candidates;
}

function normalizeProfile(profile) {
  if (!profile || typeof profile !== "object" || !profile.id) return null;
  const cdpPath = String(profile.cdp_url || `/api/profiles/${profile.id}/cdp`);
  const cdpUrl = cdpPath.startsWith("http") ? cdpPath : `${cloakManagerUrl}${cdpPath.startsWith("/") ? "" : "/"}${cdpPath}`;
  return {
    id: String(profile.id),
    name: String(profile.name || profile.id),
    status: String(profile.status || "unknown"),
    platform: profile.platform ? String(profile.platform) : "",
    cdpUrl,
  };
}

function normalizeBool(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y", "t", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "n", "f", "off", "null", "none", ""].includes(normalized)) return false;
  }
  return null;
}

function accountHeaders(token) {
  return {
    ...baseHeaders,
    authorization: `Bearer ${token}`,
  };
}

function extractAccessTokenInput(value) {
  const text = String(value || "").trim();
  if (!text) return "";

  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text);
      return extractAccessToken(parsed) || String(parsed?.access_token || parsed?.token || "").trim();
    } catch {}
  }

  return text.replace(/^Bearer\s+/i, "").trim();
}

async function fetchAccountJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(options.timeoutMs || 30_000),
  });
  const text = await response.text();
  let data = null;

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text.slice(0, 500) };
  }

  return { ok: response.ok, status: response.status, data, text };
}

async function refreshAccessToken(input) {
  const refreshToken = String(input?.refresh_token || input?.refreshToken || "").trim();
  if (!refreshToken) return { success: false, error: "Refresh Token 不能为空", status: 400 };

  const result = await fetchAccountJson(openaiConfig.authUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uri: openaiConfig.redirectUri,
      grant_type: "refresh_token",
      client_id: openaiConfig.clientId,
      refresh_token: refreshToken,
    }),
  }).catch(error => ({ ok: false, status: 503, data: { message: error.message } }));

  if (result.ok && result.data?.access_token) {
    return {
      success: true,
      access_token: result.data.access_token,
      refresh_token: result.data.refresh_token || refreshToken,
      expires_in: result.data.expires_in || 864000,
      message: "刷新成功。请保存新的 Refresh Token。",
    };
  }

  return {
    success: false,
    status: result.status || 400,
    error: accountErrorMessage(result.data, "刷新失败"),
    details: redactObject(result.data),
  };
}

async function generatePaymentLink(input) {
  const token = extractAccessTokenInput(input?.token || input?.sessionText);
  const planType = String(input?.plan_type || input?.planType || "plus").toLowerCase();
  const strategy = paymentStrategy[planType] || paymentStrategy.plus;
  const region = String(input?.region || strategy.country).trim().toUpperCase();

  if (!token) return { success: false, error: "Access Token 不能为空", status: 400 };
  if (!["plus", "pro", "team", "go"].includes(planType)) {
    return { success: false, error: "无效的套餐类型", status: 400 };
  }

  const currency = currencyMap[region] || "USD";
  const billingDetails = { country: region, currency };
  const payload = paymentLinkPayload(planType, billingDetails);
  const url = `${openaiConfig.apiBase}/payments/checkout`;
  const headers = accountHeaders(token);

  let result = await fetchAccountJson(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });

  if (planType === "pro" && !result.ok) {
    result = await fetchAccountJson(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...payload, plan_name: "chatgptproplan" }),
    });
  }

  if (!result.ok) {
    return {
      success: false,
      status: result.status,
      error: accountErrorMessage(result.data, "生成失败"),
      details: redactObject(result.data),
    };
  }

  const finalUrl = extractHostedCheckoutUrl(result.data);
  if (!finalUrl) {
    return {
      success: false,
      status: 400,
      error: "未能从响应中提取支付链接",
      details: redactObject(result.data),
    };
  }

  return {
    success: true,
    url: finalUrl,
    plan_type: planType,
    region,
    currency,
    strategy: describePaymentStrategy(strategy),
  };
}

function paymentLinkPayload(planType, billingDetails) {
  const payloads = {
    plus: {
      plan_name: "chatgptplusplan",
      billing_details: billingDetails,
      checkout_ui_mode: "redirect",
    },
    pro: {
      plan_name: "chatgptpro",
      billing_details: billingDetails,
      checkout_ui_mode: "redirect",
    },
    go: {
      plan_name: "chatgptgoplan",
      billing_details: billingDetails,
      checkout_ui_mode: "redirect",
    },
    team: {
      plan_name: "chatgptteamplan",
      team_plan_data: {
        workspace_name: "Workspace",
        price_interval: "month",
        seat_quantity: 2,
      },
      billing_details: billingDetails,
      cancel_url: "https://chatgpt.com/",
      checkout_ui_mode: "redirect",
    },
  };
  return payloads[planType];
}

function describePaymentStrategy(strategy) {
  if (!strategy) return "";
  const price = [strategy.amount, strategy.usd].filter(Boolean).join(" / ");
  return `${strategy.label} (${strategy.country}/${strategy.currency})${price ? ` 推荐 ${price}` : ""}`;
}

async function accountAction(action, input) {
  const token = extractAccessTokenInput(input?.token || input?.sessionText);
  if (!token) return { success: false, error: "Access Token 不能为空", status: 400 };

  const headers = accountHeaders(token);
  if (action === "debug") return accountDebug(headers);
  if (action === "probe") return accountProbe(headers, input);
  if (action === "status") return accountStatus(headers);
  if (action === "invoices") return accountInvoices(headers, input);
  if (action === "cancel") return accountSubscriptionToggle(headers, input, "cancel");
  if (action === "renew") return accountSubscriptionToggle(headers, input, "renew");
  return { success: false, error: `未知操作: ${action}`, status: 400 };
}

async function accountDebug(headers) {
  const urls = accountStatusUrls();
  const errors = [];
  let rawData = null;
  let successUrl = "";
  let lastStatus = null;

  for (const url of urls) {
    const result = await fetchAccountJson(url, { method: "GET", headers, timeoutMs: 10_000 }).catch(error => ({ ok: false, status: 0, data: { message: error.message } }));
    lastStatus = result.status;
    if (result.ok) {
      rawData = result.data;
      successUrl = url;
      break;
    }
    errors.push({ url, status: result.status, error: accountErrorMessage(result.data, "request failed") });
  }

  return {
    success: true,
    type: "debug",
    raw_data: redactObject(rawData),
    success_url: successUrl,
    errors,
    status_code: lastStatus,
  };
}

async function accountProbe(headers, input) {
  const accountId = String(input?.account_id || input?.accountId || "").trim();
  const probeType = String(input?.probe_type || input?.probeType || "all").toLowerCase();
  const results = [];

  if (["all", "status"].includes(probeType)) {
    for (const url of [
      `${openaiConfig.apiBase}/accounts/check/v4-2023-04-27`,
      `${openaiConfig.apiBase}/accounts/check`,
      `${openaiConfig.apiBase}/me`,
      "https://chatgpt.com/backend-api/me",
      "https://chatgpt.com/backend-api/accounts/check",
      "https://chatgpt.com/backend-api/accounts/check/v4/this",
    ]) {
      const result = await fetchAccountJson(url, { method: "GET", headers, timeoutMs: 10_000 }).catch(error => ({ ok: false, status: 0, data: { message: error.message } }));
      results.push({
        type: "status",
        method: "GET",
        url,
        status_code: result.status,
        success: result.ok,
        response_preview: result.ok ? responsePreview(result.data) : undefined,
        error: result.ok ? undefined : accountErrorMessage(result.data, "request failed"),
      });
    }
  }

  if (["all", "invoice"].includes(probeType)) {
    for (const endpoint of invoiceProbeEndpoints(accountId)) {
      const result = await fetchAccountJson(endpoint.url, {
        method: endpoint.method,
        headers,
        body: endpoint.method === "POST" ? JSON.stringify(endpoint.payload || {}) : undefined,
        timeoutMs: 10_000,
      }).catch(error => ({ ok: false, status: 0, data: { message: error.message } }));
      results.push({
        type: "invoice",
        method: endpoint.method,
        url: endpoint.url,
        payload: endpoint.payload || {},
        status_code: result.status,
        success: result.ok,
        has_url: Boolean(result.data?.url || result.data?.portal_url),
        response: result.ok ? redactObject(result.data) : undefined,
        error: result.ok ? undefined : accountErrorMessage(result.data, "request failed"),
      });
    }
  }

  return { success: true, type: "probe", account_id: accountId, results };
}

async function accountStatus(headers) {
  const loaded = await loadAccountRawData(headers);
  if (!loaded.rawData) {
    return { success: false, status: 404, error: "无法获取账号状态，所有接口都失败了", errors: loaded.errors };
  }

  const email = await extractAccountEmail(loaded.rawData, headers);
  const accountInfo = extractAccountInfo(loaded.rawData);
  return {
    success: true,
    type: "status",
    source_url: loaded.successUrl,
    data: {
      email,
      ...accountInfo,
    },
  };
}

async function accountInvoices(headers, input) {
  const accountId = String(input?.account_id || input?.accountId || "").trim();
  for (const endpoint of invoiceEndpoints(accountId)) {
    const result = await fetchAccountJson(endpoint.url, {
      method: endpoint.method,
      headers,
      body: endpoint.method === "POST" ? JSON.stringify(endpoint.payload || {}) : undefined,
    }).catch(error => ({ ok: false, status: 0, data: { message: error.message } }));

    const portalUrl = result.data?.url || result.data?.portal_url;
    if (result.ok && portalUrl) {
      return { success: true, type: "invoice", url: portalUrl, method: endpoint.method, endpoint: endpoint.url };
    }
  }

  return {
    success: true,
    type: "invoice",
    url: "https://chatgpt.com/settings/billing",
    note: "无法通过 API 获取账单链接，返回账户设置页面",
  };
}

async function accountSubscriptionToggle(headers, input, action) {
  const accountId = String(input?.account_id || input?.accountId || "").trim();
  if (!accountId) return { success: false, status: 400, error: "Account ID 缺失，请先检查状态获取" };

  const result = await fetchAccountJson(`${openaiConfig.apiBase}/subscriptions/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ account_id: accountId }),
  }).catch(error => ({ ok: false, status: 0, data: { message: error.message } }));

  if (result.ok) {
    return {
      success: true,
      type: "action",
      msg: action === "cancel" ? "订阅已取消，自动续订已关闭。" : "订阅已恢复，自动续订已开启。",
    };
  }

  return {
    success: false,
    status: result.status || 400,
    error: `${action === "cancel" ? "取消" : "恢复"}失败: ${accountErrorMessage(result.data, "request failed")}`,
    details: redactObject(result.data),
  };
}

function accountStatusUrls() {
  return [
    "https://chatgpt.com/backend-api/accounts/check",
    "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27",
    "https://chatgpt.com/backend-api/me",
  ];
}

async function loadAccountRawData(headers) {
  const errors = [];
  for (const url of accountStatusUrls()) {
    const result = await fetchAccountJson(url, { method: "GET", headers }).catch(error => ({ ok: false, status: 0, data: { message: error.message } }));
    if (result.ok) return { rawData: result.data, successUrl: url, errors };
    errors.push({ url, status: result.status, error: accountErrorMessage(result.data, "request failed") });
  }
  return { rawData: null, successUrl: "", errors };
}

async function extractAccountEmail(rawData, headers) {
  const directEmail = pickEmail(rawData);
  if (directEmail) return directEmail;

  for (const url of [
    "https://chatgpt.com/backend-api/me",
    "https://chatgpt.com/backend-api/models",
    "https://chatgpt.com/backend-api/settings/beta_features",
  ]) {
    const result = await fetchAccountJson(url, { method: "GET", headers, timeoutMs: 10_000 }).catch(() => null);
    const email = result?.ok ? pickEmail(result.data) : "";
    if (email) return email;
  }

  return "Unknown";
}

function pickEmail(data) {
  return data?.email && data.email !== "Unknown"
    ? data.email
    : data?.user?.email && data.user.email !== "Unknown"
      ? data.user.email
      : "";
}

function extractAccountInfo(rawData) {
  const { accountId, entitlement } = findAccountAndEntitlement(rawData);
  const planType = entitlement?.plan_type || entitlement?.subscription_plan || "free";
  const hasActiveSubscription = normalizeBool(entitlement?.has_active_subscription);
  const willRenew = inferWillRenew(rawData, entitlement);

  return {
    plan_type: planType || "free",
    is_active: hasActiveSubscription === true,
    expires_at: formatAccountDate(entitlement?.expires_at),
    renew_at: formatAccountDate(entitlement?.renews_at),
    auto_renew: Boolean(willRenew),
    subscription_id: entitlement?.subscription_id || "N/A",
    real_account_id: accountId,
    billing_period: entitlement?.billing_period || "monthly",
    billing_currency: entitlement?.billing_currency || "USD",
    _debug_is_delinquent: rawData?.account?.isDelinquent,
    _debug_grace_period_id: rawData?.account?.gracePeriodId,
    _debug_will_renew_raw: entitlement?.will_renew,
  };
}

function findAccountAndEntitlement(rawData) {
  let accountId = null;
  let entitlement = null;

  if (Array.isArray(rawData?.accounts) && rawData.accounts.length > 0) {
    const firstAccount = rawData.accounts[0];
    accountId = firstAccount?.account_id || firstAccount?.id || null;
    entitlement = typeof firstAccount?.entitlement === "object" ? firstAccount.entitlement : firstAccount;
  }

  if (!accountId && rawData?.user?.account && typeof rawData.user.account === "object") {
    accountId = rawData.user.account.account_id || rawData.user.account.id || null;
  }

  if (!accountId && rawData?.account && typeof rawData.account === "object") {
    accountId = rawData.account.account_id || rawData.account.id || null;
  }

  if (rawData?.accounts && !Array.isArray(rawData.accounts) && typeof rawData.accounts === "object") {
    if (!entitlement && rawData.accounts.default?.entitlement) entitlement = rawData.accounts.default.entitlement;
    if (!accountId) {
      for (const value of Object.values(rawData.accounts)) {
        const account = value?.account || value;
        accountId = account?.account_id || account?.id || null;
        if (accountId) break;
      }
    }
  }

  return { accountId, entitlement: entitlement || {} };
}

function inferWillRenew(rawData, entitlement) {
  const lastSubscription = rawData?.accounts && !Array.isArray(rawData.accounts)
    ? rawData.accounts.default?.last_active_subscription
    : null;
  const lastSubscriptionWillRenew = normalizeBool(lastSubscription?.will_renew);
  if (lastSubscriptionWillRenew !== null) return lastSubscriptionWillRenew;

  const entitlementWillRenew = normalizeBool(entitlement?.will_renew);
  if (entitlementWillRenew !== null) return entitlementWillRenew;

  const delinquent = Boolean(rawData?.account?.isDelinquent || rawData?.account?.gracePeriodId || normalizeBool(entitlement?.is_delinquent) || entitlement?.grace_period_id);
  if (delinquent) return false;

  const cancelsAt = entitlement?.cancels_at;
  if (cancelsAt !== undefined && cancelsAt !== null && !["", "null", "none"].includes(String(cancelsAt).trim().toLowerCase())) return false;

  return normalizeBool(entitlement?.has_active_subscription) === true;
}

function formatAccountDate(value) {
  if (value === undefined || value === null || value === "") return "无";
  let ms = Number.NaN;

  if (typeof value === "number") {
    ms = value > 1_000_000_000_000 ? value : value * 1000;
  } else if (/^\d+(\.\d+)?$/.test(String(value))) {
    const numeric = Number(value);
    ms = numeric > 1_000_000_000_000 ? numeric : numeric * 1000;
  } else {
    ms = Date.parse(String(value));
  }

  if (!Number.isFinite(ms)) return String(value).slice(0, 16);
  const date = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = item => String(item).padStart(2, "0");
  return `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function invoiceEndpoints(accountId) {
  return [
    { method: "GET", url: `${openaiConfig.apiBase}/payments/customer_portal` },
    { method: "POST", url: `${openaiConfig.apiBase}/payments/customer_portal`, payload: {} },
    accountId ? { method: "POST", url: `${openaiConfig.apiBase}/payments/customer_portal`, payload: { account_id: accountId } } : null,
    { method: "POST", url: `${openaiConfig.apiBase}/payments/portal`, payload: {} },
    { method: "POST", url: `${openaiConfig.apiBase}/payments/billing_portal`, payload: {} },
    { method: "POST", url: `${openaiConfig.apiBase}/billing/customer_portal`, payload: {} },
    { method: "POST", url: `${openaiConfig.apiBase}/billing/portal`, payload: {} },
    { method: "GET", url: `${openaiConfig.apiBase}/billing/portal` },
    accountId ? { method: "POST", url: `${openaiConfig.apiBase}/accounts/${accountId}/billing/portal`, payload: {} } : null,
  ].filter(Boolean);
}

function invoiceProbeEndpoints(accountId) {
  return invoiceEndpoints(accountId).filter(endpoint => !(endpoint.method === "GET" && endpoint.url.endsWith("/billing/portal")));
}

function responsePreview(data) {
  return {
    has_user: Boolean(data?.user),
    has_accounts: Boolean(data?.accounts),
    has_email: Boolean(pickEmail(data)),
  };
}

function accountErrorMessage(data, fallback) {
  const message = data?.error_description || data?.detail || data?.error?.message || data?.message || data?.error || fallback;
  return typeof message === "string" ? message : JSON.stringify(message);
}

function failJob(job, error) {
  job.status = "failed";
  push(job, "error", error.message);
  push(job, "done", job.status);
}

function finishJob(job, status) {
  job.status = status;
  push(job, status === "completed" ? "status" : "error", `Job ${status}.`);
  push(job, "done", job.status);
}

function cancelJob(res, jobId) {
  const job = jobs.get(jobId);
  if (!job) return sendJson(res, { error: "Job not found" }, 404);
  push(job, "warn", "Current internal automation call cannot be interrupted safely; wait for it to finish.");
  sendJson(res, { ok: false, error: "Job cancellation is not available for internal automation calls." }, 409);
}

function attachEvents(res, jobId) {
  const job = jobs.get(jobId);
  if (!job) return sendText(res, "Job not found", 404);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });

  const client = { res };
  job.clients.add(client);
  for (const item of job.logs) writeEvent(res, item);
  reqKeepAlive(res);

  res.on("close", () => job.clients.delete(client));
}

function reqKeepAlive(res) {
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    res.write(": keepalive\n\n");
  }, 15_000);
  res.on("close", () => clearInterval(timer));
}

function push(job, type, message) {
  const item = { type, message: redact(String(message || "")), time: new Date().toISOString() };
  job.logs.push(item);
  if (job.logs.length > 1500) job.logs.splice(0, job.logs.length - 1500);
  for (const client of job.clients) writeEvent(client.res, item);
}

function jobEmitter(job) {
  return (type, message) => push(job, type, message);
}

function writeEvent(res, item) {
  res.write(`event: ${item.type}\n`);
  res.write(`data: ${JSON.stringify(item)}\n\n`);
}

function parseSessionInput(value) {
  const text = String(value || "").trim();
  if (!text) throw new Error("Session JSON is required.");

  try {
    const parsed = JSON.parse(text);
    if (!parsed || (typeof parsed !== "object" && !Array.isArray(parsed))) {
      throw new Error("Session JSON must be an object or an array.");
    }
    return parsed;
  } catch (error) {
    throw new Error(`Session must be valid JSON: ${error.message}`);
  }
}

function isProlite(sku) {
  return ["chatgptprolite", "prolite", "5x"].includes(String(sku || "").toLowerCase());
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function sendHtml(res, html) {
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function sendJson(res, value, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function sendText(res, text, status = 200) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(text);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function pageHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>ChatGPT Checkout Runner</title>
  <style>
    :root { --ink:#17211b; --muted:#5c6c62; --paper:#f5f0e8; --panel:#fffaf1; --line:#d7c8ad; --accent:#1f6f4a; --accent2:#c4582b; --bad:#b3261e; --good:#146c43; --code:#111b16; }
    * { box-sizing:border-box; }
    body { margin:0; font-family: ui-serif, Georgia, Cambria, "Times New Roman", serif; color:var(--ink); background: radial-gradient(circle at 8% 8%, #fff7d8 0, transparent 28rem), radial-gradient(circle at 82% 12%, #d5ead5 0, transparent 24rem), linear-gradient(135deg,#f4efe5,#e8dcc8 58%,#d9e2d0); min-height:100vh; }
    main { width:100%; margin:0; padding:20px; display:grid; grid-template-columns:minmax(520px, .85fr) minmax(720px, 1.15fr); gap:20px; align-items:start; }
    header { grid-column:1 / -1; display:flex; justify-content:space-between; align-items:flex-end; gap:20px; border-bottom:2px solid var(--ink); padding-bottom:18px; }
    h1 { margin:0; font-size:clamp(34px,5vw,72px); line-height:.88; letter-spacing:-.06em; }
    .subtitle { margin:0; max-width:640px; color:var(--muted); font-family: ui-sans-serif, system-ui, sans-serif; font-size:14px; line-height:1.55; }
    .form-grid { display:grid; grid-template-columns:1fr; gap:10px; }
    .left-panel { display:grid; grid-template-columns:1fr; gap:10px; }
    .tabs { display:flex; gap:8px; flex-wrap:wrap; }
    .tab-button { background:#ece1cd; color:var(--ink); border:1px solid var(--line); }
    .tab-button.active { background:var(--ink); color:white; }
    .tab-panel { display:none; }
    .tab-panel.active { display:block; }
    section { background: color-mix(in srgb, var(--panel) 94%, white); border:1px solid var(--line); border-radius:16px; box-shadow:0 18px 50px rgba(57,41,21,.12); padding:12px; }
    section.wide { grid-column:1 / -1; }
    .log-panel { position:sticky; top:20px; }
    main.account-mode { grid-template-columns:1fr; }
    main.account-mode .left-panel { grid-column:1 / -1; }
    main.account-mode .log-panel { display:none; }
    h2 { margin:0 0 8px; font-size:18px; letter-spacing:-.02em; }
    label { display:block; margin:7px 0 4px; font-family: ui-sans-serif, system-ui, sans-serif; font-size:10px; font-weight:800; color:#2f4337; text-transform:uppercase; letter-spacing:.06em; }
    input, select, textarea { width:100%; border:1px solid var(--line); border-radius:10px; background:#fffdf8; color:var(--ink); padding:8px 10px; font: 13px ui-sans-serif, system-ui, sans-serif; outline:none; }
    textarea { min-height:128px; resize:vertical; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    input:focus, select:focus, textarea:focus { border-color:var(--accent); box-shadow:0 0 0 3px rgba(31,111,74,.13); }
    .grid { display:grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap:8px; }
    .grid3 { display:grid; grid-template-columns: 2fr 1fr 1fr; gap:8px; }
    .hint { margin:5px 0 0; color:var(--muted); font:11px ui-sans-serif, system-ui, sans-serif; line-height:1.35; }
    .route { margin-top:8px; padding:8px 10px; border-radius:10px; background:#ecf3e8; border:1px solid #c9dcc4; font:12px ui-sans-serif, system-ui, sans-serif; }
    .actions { display:flex; gap:8px; align-items:center; justify-content:flex-end; margin-top:10px; }
    button { border:0; border-radius:999px; padding:9px 14px; background:var(--ink); color:white; cursor:pointer; font:800 13px ui-sans-serif, system-ui, sans-serif; }
    button.secondary { background:#ece1cd; color:var(--ink); }
    button:disabled { opacity:.55; cursor:not-allowed; }
    button.tiny { padding:5px 9px; font-size:11px; background:#ece1cd; color:var(--ink); }
    .field-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-top:7px; }
    .field-head label { margin:0; }
    .check { display:flex; align-items:center; gap:7px; margin:8px 0; font:13px ui-sans-serif, system-ui, sans-serif; }
    .check input { width:auto; }
    pre { margin:0; min-height:760px; max-height:calc(100vh - 150px); overflow:auto; background:var(--code); color:#d9f1df; border-radius:16px; padding:16px; font:12px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space:pre-wrap; word-break:break-word; }
    pre.account-result { min-height:420px; max-height:calc(100vh - 360px); margin-top:10px; }
    .pill { display:inline-flex; border:1px solid var(--line); border-radius:999px; padding:6px 10px; font:12px ui-sans-serif, system-ui, sans-serif; background:#fffaf1; }
    .cdp-pill { flex:0 0 auto; border-radius:999px; padding:4px 9px; font:800 11px ui-sans-serif, system-ui, sans-serif; border:1px solid var(--line); background:#fffaf1; color:var(--muted); }
    .cdp-pill.checking { background:#fff2d8; color:#8a5200; border-color:#e6c47b; }
    .cdp-pill.ok { background:#e5f3e8; color:var(--good); border-color:#aad0b5; }
    .cdp-pill.bad { background:#ffe9e7; color:var(--bad); border-color:#e2aaa5; }
    .status { color:var(--good); }
    .stderr,.error { color:#ffb4ab; }
    .warn { color:#ffd179; }
    @media (max-width: 1080px) { main { grid-template-columns:1fr; padding:14px; } .log-panel { position:static; } pre { min-height:420px; max-height:720px; } }
    @media (max-width: 720px) { header { display:block; } .form-grid,.grid,.grid3 { grid-template-columns:1fr; } }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <div class="pill">Local runner</div>
        <h1>Checkout<br/>Console</h1>
      </div>
      <p class="subtitle">最终策略：Plus 走菲律宾 PH/PHP，5x 走埃及 EG/EGP，20x 走菲律宾 PH/PHP。chatgptprolite 走 ChatGPT custom checkout；其它套餐在 chatgpt.com 同一标签生成并打开 hosted checkout。</p>
    </header>

    <div class="left-panel">
      <div class="tabs">
        <button class="tab-button active" type="button" data-tab="automation">支付自动化</button>
        <button class="tab-button" type="button" data-tab="account">账号管理</button>
      </div>

      <div id="automationTab" class="tab-panel active">
        <div class="form-grid">
          <section>
            <h2>连接与 Session</h2>
        <div class="field-head">
          <label for="cdpUrl">CDP_URL</label>
          <span id="cdpStatus" class="cdp-pill">CDP 未检测</span>
        </div>
        <div class="grid">
          <select data-cache id="profileSelect">
            <option value="">加载 profile 中...</option>
            <option value="custom">自定义 CDP_URL</option>
          </select>
          <button id="refreshProfilesBtn" class="tiny" type="button">刷新 profiles</button>
        </div>
        <input data-cache id="cdpUrl" value="${escapeHtml(defaultCdpUrl)}" placeholder="http://manager:8180/api/profiles/.../cdp 或 wss://..." />
        <p class="hint">自动从 manager 的 /api/profiles 拉取；可选 profile，也可以手动填写其它 CDP_URL。这个字段会缓存。</p>

        <label for="sessionText">Session JSON</label>
        <textarea id="sessionText" spellcheck="false" placeholder='必须是 JSON，例如：{"sessionToken":"...","accessToken":"..."}'></textarea>
        <p class="hint">Session 不会缓存；后端只接受 JSON，不接受纯字符串或 curl 文本。</p>
          </section>

          <section>
            <h2>套餐与执行</h2>
        <label for="sku">套餐</label>
        <select data-cache id="sku">
          <option value="plus">Plus - chatgptplusplan (PH/PHP) 推荐 $15.96</option>
          <option value="prolite">5x / Pro Lite - chatgptprolite (EG/EGP) 推荐 $88.33</option>
          <option value="pro">20x / Pro - chatgptpro (PH/PHP) 推荐 $144.92</option>
          <option value="go">Go - chatgptgoplan (IN/INR)</option>
        </select>
        <div id="route" class="route"></div>
        <label class="check"><input data-cache id="submitPayment" type="checkbox" /> 点击最终提交/Subscribe</label>
        <label class="check"><input data-cache id="waitForManualAction" type="checkbox" checked /> 遇到人工验证时等待</label>
        <label class="check"><input data-cache id="useIsolatedContext" type="checkbox" checked /> 每次任务使用独立 Context</label>
        <label class="check"><input data-cache id="closePagesOnFinish" type="checkbox" checked /> 执行结束关闭 checkout 页面</label>
        <div class="actions">
          <button id="runBtn">开始执行</button>
          <button id="cancelBtn" class="secondary" disabled>停止</button>
        </div>
          </section>

          <section>
            <h2>卡信息</h2>
        <div class="grid3">
          <div><label>卡号</label><input data-cache id="cardNumber" value="4242424242424242" autocomplete="off" /></div>
          <div><label>有效期</label><input data-cache id="cardExpiry" value="12 / 30" /></div>
          <div><label>CVC</label><input data-cache id="cardCvc" value="123" autocomplete="off" /></div>
        </div>
        <label>持卡人姓名</label><input data-cache id="cardName" value="Test User" />
        <p class="hint">卡信息会缓存到当前浏览器 localStorage，换浏览器或清缓存后消失。</p>
          </section>

          <section>
            <h2>地址信息</h2>
        <div class="grid">
          <div><label>国家</label><input data-cache id="country" value="US" /></div>
          <div><label>邮编</label><input data-cache id="postalCode" value="94105" /></div>
        </div>
        <label>地址 1</label><input data-cache id="line1" value="123 Main St" />
        <label>地址 2</label><input data-cache id="line2" value="" />
        <div class="grid">
          <div><label>城市</label><input data-cache id="city" value="San Francisco" /></div>
          <div><label>州/省</label><input data-cache id="state" value="CA" /></div>
        </div>
          </section>
        </div>
      </div>

      <div id="accountTab" class="tab-panel">
        <section>
          <h2>账号管理</h2>
        <label for="accountToken">Access Token / Session JSON</label>
        <textarea id="accountToken" spellcheck="false" placeholder="留空时使用上方 Session JSON；也可以直接粘贴 accessToken 或包含 accessToken 的 JSON"></textarea>
        <div class="grid">
          <div><label for="accountId">Account ID</label><input data-cache id="accountId" placeholder="检查状态后可填入/复制" /></div>
          <div><label for="accountRegion">区域</label><input data-cache id="accountRegion" value="PH" /></div>
        </div>
        <p id="accountStrategyHint" class="hint"></p>
        <div class="grid">
          <div>
            <label for="accountPlan">支付链接套餐</label>
            <select data-cache id="accountPlan">
              <option value="plus">Plus - PH/PHP 推荐 $15.96</option>
              <option value="pro">20x / Pro - PH/PHP 推荐 $144.92</option>
              <option value="go">Go - IN/INR</option>
              <option value="team">Team - US/USD</option>
            </select>
          </div>
          <div>
            <label for="probeType">Probe 类型</label>
            <select data-cache id="probeType">
              <option value="all">all</option>
              <option value="status">status</option>
              <option value="invoice">invoice</option>
            </select>
          </div>
        </div>
        <label for="refreshToken">Refresh Token</label>
        <textarea id="refreshToken" spellcheck="false" placeholder="仅用于刷新 Access Token；不会缓存"></textarea>
        <div class="actions">
          <button id="accountStatusBtn" class="secondary" type="button">检查状态</button>
          <button id="accountInvoiceBtn" class="secondary" type="button">账单链接</button>
          <button id="accountGenerateBtn" class="secondary" type="button">生成支付链接</button>
          <button id="refreshTokenBtn" class="secondary" type="button">刷新 Token</button>
        </div>
        <div class="actions">
          <button id="accountCancelBtn" class="secondary" type="button">取消订阅</button>
          <button id="accountRenewBtn" class="secondary" type="button">恢复订阅</button>
          <button id="accountDebugBtn" class="secondary" type="button">Debug</button>
          <button id="accountProbeBtn" class="secondary" type="button">Probe</button>
        </div>
        <pre id="accountResult" class="account-result"></pre>
        </section>
      </div>
    </div>

    <section class="log-panel">
      <h2>实时执行状态</h2>
      <pre id="log"></pre>
    </section>
  </main>
<script>
const $ = id => document.getElementById(id);
const route = $('route');
const log = $('log');
const cdpStatus = $('cdpStatus');
const profileSelect = $('profileSelect');
const accountResult = $('accountResult');
const accountStrategyHint = $('accountStrategyHint');
const cacheKey = 'cloakbrowser.checkout.dashboard.v1';
const paymentStrategy = ${JSON.stringify(paymentStrategy)};
let currentJob = null;
let events = null;
let cdpCheckTimer = null;
let cdpCheckSeq = 0;
let profileLoadSeq = 0;

function loadCache() {
  try {
    const cache = JSON.parse(localStorage.getItem(cacheKey) || '{}');
    for (const el of document.querySelectorAll('[data-cache]')) {
      if (!(el.id in cache)) continue;
      if (el.type === 'checkbox') el.checked = Boolean(cache[el.id]);
      else el.value = cache[el.id];
    }
  } catch {}
}

function saveCache() {
  const cache = {};
  for (const el of document.querySelectorAll('[data-cache]')) {
    cache[el.id] = el.type === 'checkbox' ? el.checked : el.value;
  }
  localStorage.setItem(cacheKey, JSON.stringify(cache));
}

function strategyFor(key) {
  return paymentStrategy[key] || paymentStrategy.plus;
}

function formatStrategy(strategy) {
  const price = [strategy.amount, strategy.usd].filter(Boolean).join(' / ');
  return strategy.label + ' (' + strategy.country + '/' + strategy.currency + ')' + (price ? ' 推荐 ' + price : '');
}

function updateRoute() {
  const sku = $('sku').value;
  const path = sku === 'prolite' || sku === '5x'
    ? '路径：chatgptprolite custom checkout，不生成 TARGET_URL。'
    : '路径：在 chatgpt.com 同一标签生成 hosted TARGET_URL，并在同一标签打开填写。';
  route.textContent = '策略：' + formatStrategy(strategyFor(sku)) + '。' + path;
}

function updateAccountStrategy(options = {}) {
  const plan = $('accountPlan').value;
  const strategy = strategyFor(plan);
  const region = $('accountRegion');
  const currentRegion = region.value.trim().toUpperCase();
  let changed = false;

  if (options.forceRegion || !currentRegion || (options.fixLegacyRegion && currentRegion === 'US' && strategy.country !== 'US')) {
    region.value = strategy.country;
    changed = true;
  }

  accountStrategyHint.textContent = '生成支付链接默认策略：' + formatStrategy(strategy) + '；区域可手动覆盖。';
  return changed;
}

loadCache();
if (updateAccountStrategy({ fixLegacyRegion: true })) saveCache();
for (const el of document.querySelectorAll('[data-cache]')) el.addEventListener('input', saveCache);
for (const button of document.querySelectorAll('[data-tab]')) {
  button.addEventListener('click', () => setActiveTab(button.dataset.tab));
}
$('sku').addEventListener('change', () => { updateRoute(); saveCache(); });
$('accountPlan').addEventListener('change', () => { updateAccountStrategy({ forceRegion: true }); saveCache(); });
$('accountRegion').addEventListener('input', () => updateAccountStrategy());
$('profileSelect').addEventListener('change', () => {
  const value = profileSelect.value;
  if (value && value !== 'custom') {
    $('cdpUrl').value = value;
    saveCache();
    scheduleCdpCheck(120);
  }
});
$('refreshProfilesBtn').addEventListener('click', () => loadProfiles());
$('cdpUrl').addEventListener('input', () => scheduleCdpCheck());
$('cdpUrl').addEventListener('blur', () => checkCdpStatusNow());
updateRoute();
updateAccountStrategy();
loadProfiles();
scheduleCdpCheck(120);

function setActiveTab(tab) {
  document.querySelector('main').classList.toggle('account-mode', tab === 'account');
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.classList.toggle('active', button.dataset.tab === tab);
  }
  $('automationTab').classList.toggle('active', tab === 'automation');
  $('accountTab').classList.toggle('active', tab === 'account');
}

function append(item) {
  const line = '[' + item.time + '] ' + item.type.toUpperCase() + ' ' + item.message + '\\n';
  const span = document.createElement('span');
  span.className = item.type;
  span.textContent = line;
  log.appendChild(span);
  log.scrollTop = log.scrollHeight;
}

function validateSessionJson() {
  const text = $('sessionText').value.trim();
  if (!text) throw new Error('Session JSON 不能为空');
  try {
    const parsed = JSON.parse(text);
    if (!parsed || (typeof parsed !== 'object' && !Array.isArray(parsed))) {
      throw new Error('必须是 JSON object 或 cookie array');
    }
  }
  catch (error) { throw new Error('Session 必须是有效 JSON: ' + error.message); }
}

function accountTokenValue() {
  return $('accountToken').value.trim() || $('sessionText').value.trim();
}

function showAccountResult(value) {
  accountResult.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

async function callAccountApi(path, payload) {
  showAccountResult('请求中...');
  const res = await fetch(path, {
    method:'POST',
    headers:{ 'Content-Type':'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({ success:false, error:'响应解析失败' }));
  showAccountResult(data);
  if (!res.ok || data.success === false) throw new Error(data.error || 'account request failed');
  return data;
}

function accountPayload(extra = {}) {
  return {
    token: accountTokenValue(),
    account_id: $('accountId').value.trim(),
    ...extra
  };
}

async function loadProfiles() {
  const seq = ++profileLoadSeq;
  const currentCdpUrl = $('cdpUrl').value;
  profileSelect.innerHTML = '<option value="">加载 profile 中...</option><option value="custom">自定义 CDP_URL</option>';
  try {
    const res = await fetch('/api/profiles');
    const data = await res.json();
    if (seq !== profileLoadSeq) return;
    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    profileSelect.innerHTML = '';

    if (profiles.length === 0) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = data.ok ? '没有可用 profile' : 'profile 拉取失败';
      profileSelect.appendChild(option);
    }

    for (const profile of profiles) {
      const option = document.createElement('option');
      option.value = profile.cdpUrl;
      option.textContent = profile.name + ' · ' + profile.status + ' · ' + profile.id.slice(0, 8);
      profileSelect.appendChild(option);
    }

    const custom = document.createElement('option');
    custom.value = 'custom';
    custom.textContent = '自定义 CDP_URL';
    profileSelect.appendChild(custom);

    const match = profiles.find(profile => profile.cdpUrl === currentCdpUrl);
    if (match) profileSelect.value = match.cdpUrl;
    else if (currentCdpUrl) profileSelect.value = 'custom';
    else if (profiles[0]) {
      profileSelect.value = profiles[0].cdpUrl;
      $('cdpUrl').value = profiles[0].cdpUrl;
      saveCache();
      scheduleCdpCheck(120);
    }
  } catch {
    if (seq !== profileLoadSeq) return;
    profileSelect.innerHTML = '<option value="">profile 拉取失败</option><option value="custom">自定义 CDP_URL</option>';
    if (currentCdpUrl) profileSelect.value = 'custom';
  }
}

$('refreshTokenBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/refresh', { refresh_token: $('refreshToken').value.trim() });
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountGenerateBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/generate', accountPayload({
      plan_type: $('accountPlan').value,
      region: $('accountRegion').value
    }));
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountStatusBtn').onclick = async () => {
  try {
    const data = await callAccountApi('/api/account/status', accountPayload());
    if (data?.data?.real_account_id) {
      $('accountId').value = data.data.real_account_id;
      saveCache();
    }
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountInvoiceBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/invoices', accountPayload());
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountCancelBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/cancel', accountPayload());
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountRenewBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/renew', accountPayload());
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountDebugBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/debug', accountPayload());
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

$('accountProbeBtn').onclick = async () => {
  try {
    await callAccountApi('/api/account/probe', accountPayload({
      probe_type: $('probeType').value
    }));
  } catch (error) {
    showAccountResult({ success:false, error:error.message });
  }
};

function setCdpStatus(kind, text) {
  cdpStatus.className = 'cdp-pill' + (kind ? ' ' + kind : '');
  cdpStatus.textContent = text;
}

function scheduleCdpCheck(delay = 600) {
  clearTimeout(cdpCheckTimer);
  cdpCheckTimer = setTimeout(checkCdpStatusNow, delay);
}

async function checkCdpStatusNow() {
  const seq = ++cdpCheckSeq;
  setCdpStatus('checking', 'CDP 检测中');
  try {
    const res = await fetch('/api/cdp-status', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ cdpUrl: $('cdpUrl').value })
    });
    const data = await res.json();
    if (seq !== cdpCheckSeq) return;
    if (data.ok) {
      setCdpStatus('ok', 'CDP 可用 · ' + data.contextCount + ' ctx / ' + data.pageCount + ' tabs');
    } else {
      setCdpStatus('bad', 'CDP 不可用');
    }
  } catch {
    if (seq === cdpCheckSeq) setCdpStatus('bad', 'CDP 不可用');
  }
}

$('runBtn').onclick = async () => {
  log.textContent = '';
  try { validateSessionJson(); }
  catch (error) { append({ type:'error', message:error.message, time:new Date().toISOString() }); return; }
  await checkCdpStatusNow();
  saveCache();
  $('runBtn').disabled = true;
  $('cancelBtn').disabled = false;
  const payload = {
    cdpUrl: $('cdpUrl').value,
    sessionText: $('sessionText').value,
    sku: $('sku').value,
    submitPayment: $('submitPayment').checked,
    waitForManualAction: $('waitForManualAction').checked,
    useIsolatedContext: $('useIsolatedContext').checked,
    closePagesOnFinish: $('closePagesOnFinish').checked,
    card: { number: $('cardNumber').value, expiry: $('cardExpiry').value, cvc: $('cardCvc').value, name: $('cardName').value },
    address: { country: $('country').value, line1: $('line1').value, line2: $('line2').value, city: $('city').value, state: $('state').value, postalCode: $('postalCode').value }
  };
  try {
    const res = await fetch('/api/run', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'run failed');
    currentJob = data.jobId;
    events?.close();
    events = new EventSource('/api/jobs/' + currentJob + '/events');
    for (const type of ['status','stdout','stderr','warn','error','done']) {
      events.addEventListener(type, event => {
        const item = JSON.parse(event.data);
        append(item);
        if (type === 'done') {
          $('runBtn').disabled = false;
          $('cancelBtn').disabled = true;
          events.close();
        }
      });
    }
  } catch (error) {
    append({ type:'error', message:error.message, time:new Date().toISOString() });
    $('runBtn').disabled = false;
    $('cancelBtn').disabled = true;
  }
};

$('cancelBtn').onclick = async () => {
  if (!currentJob) return;
  await fetch('/api/jobs/' + currentJob + '/cancel', { method:'POST' });
};
</script>
</body>
</html>`;
}
