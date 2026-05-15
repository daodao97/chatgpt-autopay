import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import {
  cleanupCdpContext,
  createAutomationContext,
  isCheckoutPageUrl,
  maximizePageWindow,
} from "./lib/cdp.js";
import { loadEnvFile } from "./lib/env.js";
import { redactUrl } from "./lib/redact.js";
import { normalizeSpace } from "./lib/text.js";

const errorContainerSelectors = [
  '[role="alert"]',
  '[aria-live="assertive"]',
  '[aria-live="polite"]',
  '[data-testid*="error" i]',
  '[data-test*="error" i]',
  '[data-qa*="error" i]',
  '[id*="error" i]',
  '[class*="error" i]',
];

const invalidFieldSelectors = [
  'input[aria-invalid="true"]',
  'select[aria-invalid="true"]',
  'textarea[aria-invalid="true"]',
  'input[data-invalid="true"]',
  'select[data-invalid="true"]',
  'textarea[data-invalid="true"]',
];

let mock = {};
let submitErrorWaitMs = 125_000;
let waitForManualAction = false;
let manualActionWaitMs = 180_000;
let currentEmit = defaultEmit;

export async function runHostedCheckout(request, emit = defaultEmit) {
  const config = configureHostedCheckout(request, emit);

  if (!config.cdpUrl) throw new Error("Set CDP_URL before running hosted checkout.");
  if (!config.targetUrl) throw new Error("Set targetUrl before running hosted checkout.");

  const browser = await chromium.connectOverCDP(config.cdpUrl);
  let activeContext = null;
  let activePage = null;
  let isolatedContext = false;

  try {
    const contextState = await createAutomationContext(browser, config.useIsolatedContext, emitCdpLog);
    const context = contextState.context;
    isolatedContext = contextState.isolated;
    activeContext = context;
    const page = context.pages()[0] || await context.newPage();
    activePage = page;
    await automateHostedCheckoutPage(page, config);
  } finally {
    await cleanupCdpContext(browser, activeContext, activePage, {
      isolatedContext,
      closePagesOnFinish: config.closePagesOnFinish,
      emit: emitCdpLog,
    });
    if (typeof browser.disconnect === "function") await browser.disconnect();
    currentEmit = defaultEmit;
  }
}

export async function runHostedCheckoutOnPage(page, request, emit = defaultEmit) {
  const config = configureHostedCheckout(request, emit);
  if (!page) throw new Error("A Playwright page is required for hosted checkout.");
  if (!config.targetUrl && !isHostedCheckoutUrl(page.url())) {
    throw new Error("Set targetUrl or navigate the page to a hosted checkout URL before running hosted checkout.");
  }

  try {
    await automateHostedCheckoutPage(page, config);
  } finally {
    currentEmit = defaultEmit;
  }
}

function configureHostedCheckout(request, emit = defaultEmit) {
  currentEmit = emit || defaultEmit;
  mock = buildMock(request);
  submitErrorWaitMs = Number.parseInt(String(request.submitErrorWaitMs || 125_000), 10);
  waitForManualAction = request.waitForManualAction === true;
  manualActionWaitMs = Number.parseInt(String(request.manualActionWaitMs || process.env.MANUAL_ACTION_WAIT_MS || "180000"), 10);

  return {
    cdpUrl: request.cdpUrl || "",
    targetUrl: request.targetUrl || "",
    submitPayment: request.submitPayment !== false,
    checkAgentDisclosure: request.checkAgentDisclosure === true,
    useIsolatedContext: request.useIsolatedContext !== false,
    closePagesOnFinish: request.closePagesOnFinish !== false,
  };
}

async function automateHostedCheckoutPage(page, config) {
  await maximizePageWindow(page, emitCdpLog);

  if (config.targetUrl) {
    await page.goto(config.targetUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
  }
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});

  logInfo(`Opened checkout page: ${redactUrl(page.url())}`);
  await printFinalPaymentAmount(page);
  await ensureCardPaymentMethod(page);

  await fill(page, "#cardNumber", mock.cardNumber, "card number");
  await fill(page, "#cardExpiry", mock.cardExpiry, "card expiry");
  await fill(page, "#cardCvc", mock.cardCvc, "card CVC");
  await fill(page, "#billingName", mock.cardholderName, "cardholder name");

  await select(page, "#billingCountry", mock.billingCountry, "billing country");
  await page.waitForTimeout(500);

  await fill(page, "#billingAddressLine1", mock.billingAddressLine1, "billing address line 1");

  if (mock.billingAddressLine2) {
    await fill(page, "#billingAddressLine2", mock.billingAddressLine2, "billing address line 2");
  }

  await fill(page, "#billingLocality", mock.billingCity, "billing city");
  await fill(page, "#billingPostalCode", mock.billingPostalCode, "billing postal code");

  if (mock.billingState) {
    await selectIfPresent(page, "#billingAdministrativeArea", mock.billingState, "billing state");
  }

  await check(page, "#termsOfServiceConsentCheckbox", "terms of service");

  if (config.checkAgentDisclosure) {
    await checkIfPresent(
      page,
      page.getByLabel("I am an AI agent acting on behalf of someone else"),
      "AI agent disclosure",
    );
  }

  if (config.submitPayment) {
    const outcome = await submitAndWaitForOutcome(page);

    if (outcome.status === "error") {
      printErrorTexts("Checkout errors detected after submit:", outcome.errors);
      throw new Error("Checkout errors detected after submit.");
    }
    if (outcome.status === "blocked") {
      logError("Checkout submit was blocked:");
      logError(JSON.stringify(outcome.details, null, 2));
      throw new Error("Checkout submit was blocked.");
    }
    if (outcome.status === "no-effect") {
      logError("Checkout submit click did not produce a detectable page state change:");
      logError(JSON.stringify(outcome.details, null, 2));
      throw new Error("Checkout submit click did not produce a detectable page state change.");
    }
    if (outcome.status === "pending") {
      logError("Checkout submit did not reach a confirmed success state before timeout:");
      logError(JSON.stringify(outcome.details, null, 2));
      throw new Error("Checkout submit did not reach a confirmed success state before timeout.");
    }
    if (outcome.status !== "success") {
      logError("Checkout submit reached an unrecognized outcome:");
      logError(JSON.stringify(outcome.details || {}, null, 2));
      throw new Error(`Checkout submit reached an unrecognized outcome: ${outcome.status}`);
    }

    logInfo(`Checkout submit outcome: ${outcome.status}.`);
    logInfo(`Current page after submit: ${redactUrl(page.url())}`);
  } else {
    logInfo("SUBMIT_PAYMENT=false; form was filled and terms were checked, but not submitted.");
  }
}

function buildMock(request) {
  return {
    cardNumber: request.card?.number || "4242424242424242",
    cardExpiry: request.card?.expiry || "12 / 30",
    cardCvc: request.card?.cvc || "123",
    cardholderName: request.card?.name || "Test User",
    billingCountry: request.address?.country || "US",
    billingAddressLine1: request.address?.line1 || "123 Main St",
    billingAddressLine2: request.address?.line2 || "",
    billingCity: request.address?.city || "San Francisco",
    billingState: request.address?.state || "CA",
    billingPostalCode: request.address?.postalCode || "94105",
  };
}

function defaultEmit(event) {
  const writer = event.type === "stderr" || event.type === "error" ? console.error : event.type === "warn" ? console.warn : console.log;
  writer(event.message);
}

function logInfo(message) { currentEmit({ type: "stdout", message: String(message) }); }
function logError(message) { currentEmit({ type: "stderr", message: String(message) }); }
function logWarn(message) { currentEmit({ type: "warn", message: String(message) }); }
function emitCdpLog(type, message) { currentEmit({ type: type === "status" ? "stdout" : type, message: String(message) }); }

function hostedRequestFromEnv() {
  const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
  const cdpUrl = process.env.CDP_URL || (profileId ? `http://localhost:8080/api/profiles/${profileId}/cdp` : "");
  return {
    cdpUrl,
    targetUrl: process.env.TARGET_URL || "",
    submitPayment: process.env.SUBMIT_PAYMENT?.toLowerCase() !== "false",
    checkAgentDisclosure: process.env.CHECK_AGENT_DISCLOSURE?.toLowerCase() === "true",
    useIsolatedContext: process.env.USE_ISOLATED_CONTEXT?.toLowerCase() !== "false",
    submitErrorWaitMs: Number.parseInt(process.env.SUBMIT_ERROR_WAIT_MS || "125000", 10),
    waitForManualAction: process.env.WAIT_FOR_MANUAL_ACTION?.toLowerCase() === "true",
    manualActionWaitMs: Number.parseInt(process.env.MANUAL_ACTION_WAIT_MS || "180000", 10),
    closePagesOnFinish: process.env.CLOSE_PAGES_ON_FINISH?.toLowerCase() !== "false",
    card: {
      number: process.env.MOCK_CARD_NUMBER,
      expiry: process.env.MOCK_CARD_EXPIRY,
      cvc: process.env.MOCK_CARD_CVC,
      name: process.env.MOCK_CARDHOLDER_NAME,
    },
    address: {
      country: process.env.MOCK_BILLING_COUNTRY,
      line1: process.env.MOCK_BILLING_ADDRESS_LINE1,
      line2: process.env.MOCK_BILLING_ADDRESS_LINE2,
      city: process.env.MOCK_BILLING_CITY,
      state: process.env.MOCK_BILLING_STATE,
      postalCode: process.env.MOCK_BILLING_POSTAL_CODE,
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFile(".env");
  runHostedCheckout(hostedRequestFromEnv()).catch(error => {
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

async function fill(page, selector, value, label) {
  const locator = page.locator(selector);
  await locator.waitFor({ state: "visible", timeout: 30_000 });
  await locator.fill(value);
  logInfo(`Filled ${label}.`);
}

async function select(page, selector, value, label) {
  const locator = page.locator(selector);
  await locator.waitFor({ state: "visible", timeout: 30_000 });
  await locator.selectOption(value);
  logInfo(`Selected ${label}: ${value}.`);
}

async function selectIfPresent(page, selector, value, label) {
  const locator = page.locator(selector);
  if (await locator.count() === 0) {
    logInfo(`Skipped ${label}; selector not present.`);
    return;
  }

  if (!await locator.isVisible()) {
    logInfo(`Skipped ${label}; selector not visible.`);
    return;
  }

  await locator.selectOption(value);
  logInfo(`Selected ${label}: ${value}.`);
}

async function check(page, selector, label) {
  const locator = page.locator(selector);
  await locator.waitFor({ state: "visible", timeout: 30_000 });
  await locator.check();
  logInfo(`Checked ${label}.`);
}

async function checkIfPresent(page, locator, label) {
  if (await locator.count() === 0) {
    logInfo(`Skipped ${label}; checkbox not present.`);
    return;
  }

  if (!await locator.isVisible()) {
    logInfo(`Skipped ${label}; checkbox not visible.`);
    return;
  }

  try {
    await locator.check({ timeout: 3_000 });
    logInfo(`Checked ${label}.`);
  } catch (error) {
    logInfo(`Skipped ${label}; checkbox could not be checked: ${error.message.split("\n")[0]}`);
  }
}

async function ensureCardPaymentMethod(page) {
  const cardNumber = page.locator("#cardNumber");

  if (await isVisible(cardNumber)) {
    logInfo("Payment method: Card already selected.");
    return;
  }

  const cardSelectors = [
    '[data-testid="card-accordion-item"]',
    '[aria-labelledby="payment-method-label-card"]',
    '#payment-method-label-card',
  ];

  for (const selector of cardSelectors) {
    const locator = page.locator(selector);

    if (await locator.count() === 0) continue;
    if (!await isVisible(locator)) continue;

    await locator.scrollIntoViewIfNeeded();
    await locator.click({ timeout: 5_000 }).catch(async () => {
      await locator.evaluate(element => {
        element.closest('[data-testid="card-accordion-item"], [role="listitem"], button, label, div')?.click();
      });
    });

    await page.waitForTimeout(500);

    if (await isVisible(cardNumber)) {
      logInfo(`Payment method selected: Card via ${selector}.`);
      return;
    }
  }

  const cardLabel = page.getByText("Card", { exact: true });

  if (await cardLabel.count() > 0 && await isVisible(cardLabel)) {
    await cardLabel.scrollIntoViewIfNeeded();
    await cardLabel.click({ timeout: 5_000 });
    await page.waitForTimeout(500);

    if (await isVisible(cardNumber)) {
      logInfo("Payment method selected: Card via text label.");
      return;
    }
  }

  throw new Error("Unable to select Card payment method; #cardNumber did not become visible.");
}

async function isVisible(locator) {
  await locator.waitFor({ state: "visible", timeout: 2_000 }).catch(() => {});
  return await locator.isVisible().catch(() => false);
}

async function printFinalPaymentAmount(page) {
  const amount = await getFinalPaymentAmount(page);

  if (!amount) {
    logWarn("Final payment amount: not found.");
    return;
  }

  logInfo(`Final payment amount: ${amount.text}`);
  logInfo(`Final payment amount selector: ${amount.selector}`);
}

async function getFinalPaymentAmount(page) {
  const stableAmount = page.locator("#OrderDetails-TotalAmount");

  if (await stableAmount.count() > 0 && await stableAmount.isVisible().catch(() => false)) {
    const text = normalizeSpace(await stableAmount.innerText().catch(() => ""));

    if (text) {
      return {
        selector: "#OrderDetails-TotalAmount",
        text,
        source: "stable-selector",
      };
    }
  }

  return await page.evaluate(() => {
    function normalizeSpace(value) {
      return String(value || "").replace(/\s+/g, " ").trim();
    }

    function isVisible(element) {
      if (!(element instanceof Element)) return false;
      if (element.closest('[aria-hidden="true"]')) return false;

      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }

      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    function selectorFor(element) {
      if (!(element instanceof Element)) return "";
      if (element.id) return `#${globalThis.CSS?.escape ? CSS.escape(element.id) : element.id}`;

      for (const attr of ["data-testid", "data-test", "data-qa"]) {
        const value = element.getAttribute(attr);
        if (value) return `${element.tagName.toLowerCase()}[${attr}="${value.replace(/"/g, '\\"')}"]`;
      }

      const parts = [];
      let current = element;
      while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement && parts.length < 6) {
        const siblings = Array.from(current.parentElement?.children || []).filter(sibling => sibling.tagName === current.tagName);
        const suffix = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
        parts.unshift(`${current.tagName.toLowerCase()}${suffix}`);
        current = current.parentElement;
      }

      return parts.join(" > ");
    }

    const amountPattern = /(?:[$€£¥₱₹]|US\$|USD|EUR|GBP|PHP)\s?\d[\d,]*(?:\.\d{2})?/i;
    const totalLabels = [
      "total due today",
      "amount due",
      "total",
      "due today",
      "pay today",
    ];

    const visibleElements = Array.from(document.querySelectorAll("body *")).filter(isVisible);

    for (const label of totalLabels) {
      const labelElement = visibleElements.find(element => normalizeSpace(element.innerText || element.textContent).toLowerCase() === label);
      const container = labelElement?.parentElement?.parentElement || labelElement?.parentElement;
      const text = normalizeSpace(container?.innerText || container?.textContent || "");
      const match = text.match(amountPattern);

      if (match) {
        return {
          selector: selectorFor(container),
          text: match[0],
          source: `label:${label}`,
        };
      }
    }

    const amountElements = visibleElements
      .map(element => ({
        element,
        text: normalizeSpace(element.innerText || element.textContent || ""),
      }))
      .filter(item => amountPattern.test(item.text))
      .map(item => ({
        selector: selectorFor(item.element),
        text: item.text.match(amountPattern)[0],
        source: "visible-amount-fallback",
      }));

    return amountElements.at(-1) || null;
  }).catch(() => null);
}

async function submitAndWaitForOutcome(page) {
  const submitButton = page.locator('[data-testid="hosted-payment-submit-button"]').first();
  await submitButton.waitFor({ state: "visible", timeout: 30_000 });

  const before = {
    url: page.url(),
    button: await getSubmitButtonState(page),
  };

  logInfo(`Submit button before click: ${JSON.stringify(before.button)}`);

  const submitAttempt = await submitCheckoutFormWithRetry(page, submitButton, before);
  if (submitAttempt.outcome) return submitAttempt.outcome;

  const startedAt = Date.now();
  let sawProcessing = submitAttempt.sawProcessing;
  let sawButtonStateChange = submitAttempt.sawButtonStateChange;
  let lastButtonState = submitAttempt.lastButtonState || before.button;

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

    const captcha = await collectCaptchaState(page);
    if (captcha.blocked) {
      const errors = await collectCheckoutErrors(page);
      if (errors.length > 0) {
        return { status: "error", errors };
      }

      if (waitForManualAction) {
        logInfo(`Manual hCaptcha detected. Complete it in the browser within ${manualActionWaitMs}ms.`);
        const manualOutcome = await waitForManualActionResolution(page, before.url, captcha);
        if (manualOutcome.status !== "still-blocked") {
          return manualOutcome;
        }
      }

      return {
        status: "blocked",
        details: {
          reason: "captcha-visible",
          selectors: captcha.selectors,
          texts: captcha.texts,
        },
      };
    }

    const currentUrl = page.url();
    const currentRedactedUrl = redactUrl(currentUrl);
    if (currentUrl !== before.url && isSuccessUrl(currentUrl)) {
      return {
        status: "success",
        details: {
          reason: "success-url",
          beforeUrl: redactUrl(before.url),
          afterUrl: currentRedactedUrl,
        },
      };
    }

    lastButtonState = await getSubmitButtonState(page);
    if (lastButtonState.disabled !== before.button.disabled || lastButtonState.text !== before.button.text) {
      sawButtonStateChange = true;
    }

    if (isSubmitProcessingState(lastButtonState, before.button)) {
      sawProcessing = true;
    }
  }

  return {
    status: sawProcessing || sawButtonStateChange ? "pending" : "no-effect",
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
      sawProcessing,
      sawButtonStateChange,
    },
  };
}

async function getSubmitButtonState(page) {
  return await page.locator('[data-testid="hosted-payment-submit-button"]').first().evaluate(button => {
    function normalize(value) {
      return String(value || "").replace(/\s+/g, " ").trim();
    }

    function isVisible(element) {
      if (!(element instanceof Element)) return false;
      if (element.hidden || element.closest("[hidden], [aria-hidden='true']")) return false;

      const style = window.getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
        return false;
      }

      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    function visibleText(root) {
      const texts = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

      while (walker.nextNode()) {
        const node = walker.currentNode;
        const text = normalize(node.nodeValue);
        if (!text) continue;

        const parent = node.parentElement;
        if (!parent || !isVisible(parent)) continue;

        texts.push(text);
      }

      return normalize(texts.join(" "));
    }

    const visibleTextValue = visibleText(button);
    const fullText = normalize(button.innerText || button.textContent || "");
    const disabled = Boolean(button.disabled || button.getAttribute("aria-disabled") === "true");
    const displayText = visibleTextValue.replace(/\bProcessing\b/gi, "").replace(/\s+/g, " ").trim() || visibleTextValue || fullText;
    const busy = button.getAttribute("aria-busy") === "true"
      || button.closest("[aria-busy='true']")
      || Boolean(button.querySelector("[aria-busy='true'], [data-state*='loading' i], [data-state*='processing' i], [class*='loading' i], [class*='processing' i]"));

    return {
      text: displayText,
      visibleText: visibleTextValue,
      fullText,
      disabled,
      visible: isVisible(button),
      processing: Boolean(busy),
    };
  }).catch(error => ({
    text: "",
    visibleText: "",
    fullText: "",
    disabled: false,
    visible: false,
    processing: false,
    error: error.message,
  }));
}

async function submitCheckoutFormWithRetry(page, submitButton, before) {
  const attempts = [
    {
      label: "button click",
      run: async () => {
        await submitButton.scrollIntoViewIfNeeded();
        await submitButton.click({ timeout: 5_000 });
      },
    },
    {
      label: "mouse coordinate click",
      run: async () => {
        await submitButton.scrollIntoViewIfNeeded();
        const box = await submitButton.boundingBox();
        if (!box) throw new Error("Submit button bounding box not available.");
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
        await page.mouse.down();
        await page.waitForTimeout(80);
        await page.mouse.up();
      },
    },
    {
      label: "submit icon double-click",
      run: async () => {
        const icon = page.locator("div.SubmitButton-IconContainer").first();
        const target = await icon.count().catch(() => 0) > 0 ? icon : submitButton;
        await target.scrollIntoViewIfNeeded();
        await target.click({ clickCount: 2, delay: 250, timeout: 5_000 });
      },
    },
    {
      label: "button double-click",
      run: async () => {
        await submitButton.scrollIntoViewIfNeeded();
        await submitButton.click({ clickCount: 2, delay: 250, timeout: 5_000 });
      },
    },
    {
      label: "DOM click/requestSubmit",
      run: async () => {
        await submitButton.evaluate(button => {
          button.scrollIntoView({ block: "center", inline: "center" });
          button.click();

          const form = button.closest("form");
          if (form?.requestSubmit) {
            setTimeout(() => form.requestSubmit(button), 150);
          } else if (form) {
            setTimeout(() => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })), 150);
          }
        });
      },
    },
  ];

  let lastButtonState = before.button;
  let sawProcessing = false;
  let sawButtonStateChange = false;
  const attemptErrors = [];

  for (const [index, attempt] of attempts.entries()) {
    const attemptNumber = index + 1;
    const buttonBeforeAttempt = await getSubmitButtonState(page);

    try {
      await attempt.run();
      logInfo(`Submitted checkout form (${attempt.label}, attempt ${attemptNumber}).`);
    } catch (error) {
      const message = error.message.split("\n")[0];
      attemptErrors.push({ attempt: attempt.label, error: message });
      logWarn(`Submit attempt failed (${attempt.label}): ${message}`);
      continue;
    }

    await page.waitForTimeout(1_500);

    const immediateOutcome = await collectImmediateSubmitOutcome(page, before.url);
    if (immediateOutcome) {
      return {
        outcome: immediateOutcome,
        lastButtonState,
        sawProcessing,
        sawButtonStateChange,
        attemptErrors,
      };
    }

    lastButtonState = await getSubmitButtonState(page);
    if (lastButtonState.disabled !== buttonBeforeAttempt.disabled || lastButtonState.text !== buttonBeforeAttempt.text || lastButtonState.processing !== buttonBeforeAttempt.processing) {
      sawButtonStateChange = true;
    }
    if (isSubmitProcessingState(lastButtonState, buttonBeforeAttempt)) {
      sawProcessing = true;
    }

    const urlChanged = page.url() !== before.url;
    const buttonChangedFromInitial = lastButtonState.disabled !== before.button.disabled
      || lastButtonState.text !== before.button.text
      || lastButtonState.processing !== before.button.processing;

    if (urlChanged || sawProcessing) {
      return {
        outcome: null,
        lastButtonState,
        sawProcessing,
        sawButtonStateChange,
        attemptErrors,
      };
    }

    const changedText = buttonChangedFromInitial ? ` State changed to ${JSON.stringify(lastButtonState)}, but no submit outcome was detected.` : "";
    logWarn(`Submit attempt produced no submit outcome (${attempt.label}).${changedText} Retrying.`);
  }

  logWarn("All submit click attempts completed without an immediate detectable state change.");
  if (attemptErrors.length > 0) {
    logWarn(`Submit attempt errors: ${JSON.stringify(attemptErrors)}`);
  }

  return {
    outcome: null,
    lastButtonState,
    sawProcessing,
    sawButtonStateChange,
    attemptErrors,
  };
}

function isSubmitProcessingState(current, previous = {}) {
  if (current.processing) return true;
  if (!previous.disabled && current.disabled) return true;
  return /processing|loading|submitting/i.test(current.visibleText || current.text || "");
}

async function collectImmediateSubmitOutcome(page, beforeUrl) {
  const success = await collectSuccessState(page, beforeUrl);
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

  const captcha = await collectCaptchaState(page);
  if (captcha.blocked) {
    if (waitForManualAction) {
      logInfo(`Manual hCaptcha detected. Complete it in the browser within ${manualActionWaitMs}ms.`);
      const manualOutcome = await waitForManualActionResolution(page, beforeUrl, captcha);
      if (manualOutcome.status !== "still-blocked") {
        return manualOutcome;
      }
    }

    return {
      status: "blocked",
      details: {
        reason: "captcha-visible",
        selectors: captcha.selectors,
        texts: captcha.texts,
      },
    };
  }

  return null;
}

async function waitForManualActionResolution(page, beforeUrl, initialCaptcha) {
  const startedAt = Date.now();
  let lastCaptcha = initialCaptcha;

  while (Date.now() - startedAt < manualActionWaitMs) {
    await page.waitForTimeout(1_000);

    const success = await collectSuccessState(page, beforeUrl);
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

    const captcha = await collectCaptchaState(page);
    lastCaptcha = captcha.blocked ? captcha : lastCaptcha;

    if (captcha.blocked) {
      continue;
    }

    const errors = await collectCheckoutErrors(page);
    if (errors.length > 0) {
      return { status: "error", errors };
    }

    const currentUrl = page.url();
    if (currentUrl !== beforeUrl && isSuccessUrl(currentUrl)) {
      return {
        status: "success",
        details: {
          reason: "success-url",
          beforeUrl: redactUrl(beforeUrl),
          afterUrl: redactUrl(currentUrl),
        },
      };
    }

    return {
      status: "pending",
      details: {
        previousAction: {
          reason: "captcha-visible",
          selectors: initialCaptcha.selectors,
          texts: initialCaptcha.texts,
        },
        url: redactUrl(currentUrl),
      },
    };
  }

  return {
    status: "still-blocked",
    details: {
      reason: "captcha-visible",
      selectors: lastCaptcha.selectors,
      texts: lastCaptcha.texts,
      waitMs: manualActionWaitMs,
    },
  };
}

function isCheckoutUrl(url) {
  return /pay\.openai\.com\/c\/pay|chatgpt\.com\/checkout\/openai_llc|checkout\.stripe\.com/.test(String(url || ""));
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
        if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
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

        const style = window.getComputedStyle(element);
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
          const suffix = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
          parts.unshift(`${current.tagName.toLowerCase()}${suffix}`);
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

async function collectCaptchaState(page) {
  const selectors = [];
  const texts = [];

  for (const [frameIndex, frame] of page.frames().entries()) {
    const result = await frame.evaluate(() => {
      function textOf(element) {
        return (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
      }

      function isVisible(element) {
        if (!(element instanceof Element)) return false;
        if (element.closest('[aria-hidden="true"]')) return false;

        const style = window.getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return false;
        }

        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }

      const candidates = [
        ...document.querySelectorAll('[title="Verify Answers"], [aria-label="Verify Answers"]'),
        ...document.querySelectorAll('button[aria-label*="hCaptcha" i], [role="button"][aria-label*="hCaptcha" i]'),
      ];

      return candidates
        .filter(isVisible)
        .map(element => ({
          selector: element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}${element.title ? `[title="${element.title}"]` : ""}`,
          text: textOf(element),
        }));
    }).catch(() => []);

    for (const item of result) {
      selectors.push({ frameIndex, selector: item.selector });
      if (item.text) texts.push(item.text);
    }
  }

  return {
    blocked: selectors.length > 0,
    selectors,
    texts: [...new Set(texts)],
  };
}

async function collectCheckoutErrors(page) {
  const errors = [];

  for (const [frameIndex, frame] of page.frames().entries()) {
    if (await isChallengeFrame(frame)) continue;

    const frameErrors = await frame.evaluate(
      ({ errorContainerSelectors, invalidFieldSelectors }) => {
        const results = [];

        function cssEscape(value) {
          if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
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

          const style = window.getComputedStyle(element);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
          }

          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }

        function selectorFor(element) {
          if (!(element instanceof Element)) return "";

          if (element.id) return `#${cssEscape(element.id)}`;

          for (const attr of ["data-testid", "data-test", "data-qa", "data-automation", "data-element"]) {
            const value = element.getAttribute(attr);
            if (value) return `${element.tagName.toLowerCase()}[${attr}="${cssString(value)}"]`;
          }

          const name = element.getAttribute("name");
          if (name) return `${element.tagName.toLowerCase()}[name="${cssString(name)}"]`;

          const autocomplete = element.getAttribute("autocomplete");
          if (autocomplete) {
            return `${element.tagName.toLowerCase()}[autocomplete="${cssString(autocomplete)}"]`;
          }

          const ariaLabel = element.getAttribute("aria-label");
          if (ariaLabel) return `${element.tagName.toLowerCase()}[aria-label="${cssString(ariaLabel)}"]`;

          const role = element.getAttribute("role");
          if (role) return `${element.tagName.toLowerCase()}[role="${cssString(role)}"]`;

          const parts = [];
          let current = element;
          while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement) {
            const tag = current.tagName.toLowerCase();
            const siblings = Array.from(current.parentElement?.children || [])
              .filter(sibling => sibling.tagName === current.tagName);
            const suffix = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
            parts.unshift(`${tag}${suffix}`);
            current = current.parentElement;
          }

          return parts.length ? parts.join(" > ") : element.tagName.toLowerCase();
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
          const ids = (field.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
          return ids.flatMap(id => {
            const element = document.getElementById(id);
            if (!element) return [];

            const text = textOf(element);
            return text ? [{ selector: selectorFor(element), text }] : [];
          });
        }

        function nearbyErrorTexts(field) {
          const container = field.closest("[data-qa], fieldset, form, label, div");
          if (!container) return [];

          const selectors = [
            '[role="alert"]',
            '[data-testid*="error" i]',
            '[data-test*="error" i]',
            '[data-qa*="error" i]',
            '[id*="error" i]',
            '[class*="error" i]',
          ];

          return selectors.flatMap(selector => Array.from(container.querySelectorAll(selector)))
            .filter(element => element !== field && isVisible(element))
            .map(element => ({ selector: selectorFor(element), text: textOf(element) }))
            .filter(error => error.text);
        }

        function looksLikeError(text) {
          return /declin|failed|error|invalid|incorrect|unable|try another|try again|could not|cannot|can't|problem|required|incomplete|something went wrong|known test card|live mode|expired link|payment (?:failed|error|declined|problem|unable)|card (?:declined|invalid|incorrect|expired|unsupported)|insufficient funds|资金不足|資金不足|卡异常|绑定异常|链接已过期|支付链接已过期|必填|无法|失败|错误|异常/i.test(text);
        }

        for (const selector of invalidFieldSelectors) {
          for (const field of document.querySelectorAll(selector)) {
            if (!isVisible(field)) continue;

            const describedBy = describedByTexts(field);
            const nearby = nearbyErrorTexts(field);
            const messages = [...describedBy, ...nearby];

            results.push({
              kind: "invalid-field",
              selector: selectorFor(field),
              fieldSelector: selectorFor(field),
              label: labelFor(field),
              ariaDescribedBy: field.getAttribute("aria-describedby") || "",
              text: messages.map(message => message.text).filter(Boolean).join(" | "),
              messageSelectors: messages.map(message => message.selector),
            });
          }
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

        for (const selector of errorContainerSelectors) {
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
      },
      { errorContainerSelectors, invalidFieldSelectors },
    ).catch(() => []);

    for (const error of frameErrors) {
      errors.push({
        frameIndex,
        frameUrl: redactUrl(frame.url()),
        ...error,
        text: redactUrl(error.text || ""),
      });
    }
  }

  return dedupeErrors(errors);
}

async function isChallengeFrame(frame) {
  const url = frame.url();
  if (/hcaptcha|captcha|challenge/i.test(url)) return true;

  const title = await frame.title().catch(() => "");
  if (/hcaptcha|captcha|challenge|verify/i.test(title)) return true;

  return await frame.evaluate(() => {
    const text = (document.body?.innerText || document.body?.textContent || "").replace(/\s+/g, " ").trim();
    const hasChallengeElement = Boolean(document.querySelector([
      '[aria-label="Verify Answers"]',
      '[title="Verify Answers"]',
      '[aria-label*="hcaptcha" i]',
      '[title*="hcaptcha" i]',
      '[aria-label*="captcha" i]',
      '[title*="captcha" i]',
      'button[aria-label*="verify" i]',
      'input[type="checkbox"][aria-label*="human" i]',
    ].join(",")));

    return hasChallengeElement || /hcaptcha|captcha|verify you are human|verify answers|select all|please verify|one more step|challenge/i.test(text);
  }).catch(() => false);
}

function dedupeErrors(errors) {
  const seen = new Set();
  const deduped = [];

  for (const error of errors) {
    const key = JSON.stringify([
      error.frameIndex,
      error.selector,
      error.fieldSelector,
      error.text,
    ]);

    if (seen.has(key)) continue;

    seen.add(key);
    deduped.push(error);
  }

  return deduped;
}

function isHostedCheckoutUrl(url) {
  return isCheckoutPageUrl(url);
}
