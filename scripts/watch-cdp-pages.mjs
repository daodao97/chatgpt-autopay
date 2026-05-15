import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";

loadEnvFile(".env");

const profileId = process.env.PROFILE_ID || "5ad32b20-8d72-46f2-ac04-205da3b65d4b";
const cdpUrl = process.env.CDP_URL || `http://localhost:8180/api/profiles/${profileId}/cdp`;
const pollMs = Number.parseInt(process.env.WATCH_POLL_MS || "1000", 10);
const maxRuntimeMs = Number.parseInt(process.env.WATCH_MAX_RUNTIME_MS || "0", 10);
const pageHint = String(process.env.WATCH_PAGE_HINT || "").trim();

const pageIds = new WeakMap();
const pageStates = new WeakMap();
const attachedPages = new WeakSet();
const attachedContexts = new WeakSet();
const knownPages = new Map();

let nextPageId = 1;
let browser = null;
let startedAt = Date.now();
let shuttingDown = false;

console.log(JSON.stringify({
  type: "start",
  cdpUrl,
  pollMs,
  maxRuntimeMs,
  pageHint: pageHint || null,
  startedAt: iso(startedAt),
}, null, 2));

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

try {
  browser = await chromium.connectOverCDP(cdpUrl);
  browser.on?.("disconnected", () => {
    console.log(JSON.stringify({
      type: "disconnected",
      time: iso(Date.now()),
    }, null, 2));
  });

  console.log(JSON.stringify({
    type: "connected",
    contexts: browser.contexts().length,
    pages: browser.contexts().flatMap(context => context.pages()).length,
  }, null, 2));

  while (true) {
    await snapshot(browser);

    if (maxRuntimeMs > 0 && Date.now() - startedAt >= maxRuntimeMs) {
      console.log(JSON.stringify({
        type: "stop",
        reason: "max-runtime",
        elapsedMs: Date.now() - startedAt,
      }, null, 2));
      break;
    }

    await sleep(pollMs);
  }
} catch (error) {
  console.error(JSON.stringify({
    type: "error",
    message: error.message,
  }, null, 2));
  process.exitCode = 1;
} finally {
  await shutdown("finally");
}

async function snapshot(browser) {
  const now = Date.now();
  const currentIds = new Set();
  const pageSummaries = [];

  for (const [contextIndex, context] of browser.contexts().entries()) {
    attachContext(context);

    for (const [pageIndex, page] of context.pages().entries()) {
      const id = getPageId(page);
      currentIds.add(id);
      attachPage(page);

      const current = await summarizePage(page, contextIndex, pageIndex, now);
      const previous = knownPages.get(id);

      if (!previous) {
        console.log(JSON.stringify({
          type: "page-opened",
          time: iso(now),
          pageId: id,
          ...current,
        }, null, 2));
      } else if (hasMeaningfulChange(previous, current)) {
        console.log(JSON.stringify({
          type: "page-updated",
          time: iso(now),
          pageId: id,
          previous: pickComparableState(previous),
          current: pickComparableState(current),
        }, null, 2));
      }

      const stored = { id, ...current };
      knownPages.set(id, stored);
      pageSummaries.push(stored);
    }
  }

  for (const [id, previous] of [...knownPages.entries()]) {
    if (currentIds.has(id)) continue;
    console.log(JSON.stringify({
      type: "page-closed",
      time: iso(now),
      pageId: id,
      previous: pickComparableState(previous),
    }, null, 2));
    knownPages.delete(id);
  }

  console.log(JSON.stringify({
    type: "snapshot",
    time: iso(now),
    contextCount: browser.contexts().length,
    pageCount: pageSummaries.length,
    pages: pageSummaries.map(page => ({
      pageId: page.id,
      contextIndex: page.contextIndex,
      pageIndex: page.pageIndex,
      title: page.title,
      url: page.url,
      matchesHint: matchesHint(page),
      domContentLoaded: page.domContentLoaded,
      load: page.load,
      networkPending: page.networkPending,
      networkIdle: page.networkIdle,
      consoleErrors: page.consoleErrors,
      pageErrors: page.pageErrors,
      requestFailures: page.requestFailures,
    })),
  }, null, 2));
}

function attachContext(context) {
  if (attachedContexts.has(context)) return;
  attachedContexts.add(context);

  if (typeof context.on !== "function") return;

  context.on("page", page => {
    attachPage(page);
    const id = getPageId(page);
    const contextIndex = browser.contexts().indexOf(context);
    const pageIndex = context.pages().indexOf(page);
    const current = {
      id,
      contextIndex,
      pageIndex,
      ...buildPageSnapshot(page, contextIndex, pageIndex),
    };

    if (!knownPages.has(id)) {
      knownPages.set(id, current);
      console.log(JSON.stringify({
        type: "page-opened",
        time: iso(Date.now()),
        pageId: id,
        ...pickComparableState(current),
      }, null, 2));
    }
  });
}

function attachPage(page) {
  if (attachedPages.has(page)) return;
  attachedPages.add(page);
  ensurePageState(page);

  page.on("console", message => {
    const state = ensurePageState(page);
    const type = message.type();
    const text = normalize(message.text());
    if (type === "error") state.consoleErrors += 1;
    console.log(JSON.stringify({
      type: "console",
      time: iso(Date.now()),
      pageId: getPageId(page),
      level: type,
      text,
    }, null, 2));
  });

  page.on("pageerror", error => {
    const state = ensurePageState(page);
    state.pageErrors += 1;
    console.log(JSON.stringify({
      type: "pageerror",
      time: iso(Date.now()),
      pageId: getPageId(page),
      message: error.message,
    }, null, 2));
  });

  page.on("request", () => {
    const state = ensurePageState(page);
    state.networkPending += 1;
    state.lastNetworkActivityAt = Date.now();
  });

  page.on("requestfinished", () => {
    const state = ensurePageState(page);
    state.networkPending = Math.max(0, state.networkPending - 1);
    state.lastNetworkActivityAt = Date.now();
  });

  page.on("requestfailed", request => {
    const state = ensurePageState(page);
    state.networkPending = Math.max(0, state.networkPending - 1);
    state.requestFailures += 1;
    state.lastNetworkActivityAt = Date.now();
    console.log(JSON.stringify({
      type: "requestfailed",
      time: iso(Date.now()),
      pageId: getPageId(page),
      method: request.method(),
      url: redact(request.url()),
      failure: request.failure()?.errorText || "",
    }, null, 2));
  });

  page.on("framenavigated", frame => {
    if (frame !== page.mainFrame()) return;
    const state = ensurePageState(page);
    state.lastNavigationAt = Date.now();
    console.log(JSON.stringify({
      type: "navigated",
      time: iso(Date.now()),
      pageId: getPageId(page),
      url: redact(frame.url()),
    }, null, 2));
  });

  page.on("domcontentloaded", () => {
    const state = ensurePageState(page);
    state.domContentLoaded = true;
    state.lastDomContentLoadedAt = Date.now();
    console.log(JSON.stringify({
      type: "domcontentloaded",
      time: iso(Date.now()),
      pageId: getPageId(page),
      url: redact(page.url()),
    }, null, 2));
  });

  page.on("load", () => {
    const state = ensurePageState(page);
    state.load = true;
    state.lastLoadAt = Date.now();
    console.log(JSON.stringify({
      type: "load",
      time: iso(Date.now()),
      pageId: getPageId(page),
      url: redact(page.url()),
    }, null, 2));
  });

  page.on("close", () => {
    console.log(JSON.stringify({
      type: "page-close-event",
      time: iso(Date.now()),
      pageId: getPageId(page),
    }, null, 2));
  });
}

async function summarizePage(page, contextIndex, pageIndex, now) {
  const state = ensurePageState(page);
  const title = normalize(await page.title().catch(() => ""));
  const url = redact(page.url());
  const networkIdle = state.networkPending === 0 && (now - state.lastNetworkActivityAt >= 2000);

  return {
    contextIndex,
    pageIndex,
    title,
    url,
    domContentLoaded: state.domContentLoaded,
    load: state.load,
    networkPending: state.networkPending,
    networkIdle,
    consoleErrors: state.consoleErrors,
    pageErrors: state.pageErrors,
    requestFailures: state.requestFailures,
    lastNetworkActivityAt: state.lastNetworkActivityAt,
  };
}

function buildPageSnapshot(page, contextIndex, pageIndex) {
  const state = ensurePageState(page);
  return {
    contextIndex,
    pageIndex,
    title: "",
    url: redact(page.url()),
    domContentLoaded: state.domContentLoaded,
    load: state.load,
    networkPending: state.networkPending,
    networkIdle: state.networkPending === 0,
    consoleErrors: state.consoleErrors,
    pageErrors: state.pageErrors,
    requestFailures: state.requestFailures,
    lastNetworkActivityAt: state.lastNetworkActivityAt,
  };
}

function ensurePageState(page) {
  let state = pageStates.get(page);
  if (!state) {
    state = {
      consoleErrors: 0,
      pageErrors: 0,
      requestFailures: 0,
      networkPending: 0,
      domContentLoaded: false,
      load: false,
      lastNetworkActivityAt: 0,
      lastDomContentLoadedAt: 0,
      lastLoadAt: 0,
      lastNavigationAt: 0,
    };
    pageStates.set(page, state);
  }
  return state;
}

function hasMeaningfulChange(previous, current) {
  const prev = pickComparableState(previous);
  const next = pickComparableState(current);
  return JSON.stringify(prev) !== JSON.stringify(next);
}

function pickComparableState(page) {
  return {
    contextIndex: page.contextIndex,
    pageIndex: page.pageIndex,
    title: page.title,
    url: page.url,
    domContentLoaded: page.domContentLoaded,
    load: page.load,
    networkPending: page.networkPending,
    consoleErrors: page.consoleErrors,
    pageErrors: page.pageErrors,
    requestFailures: page.requestFailures,
    matchesHint: matchesHint(page),
  };
}

function matchesHint(page) {
  if (!pageHint) return true;
  return String(page.url || page.title || "").includes(pageHint);
}

function getPageId(page) {
  let id = pageIds.get(page);
  if (!id) {
    id = nextPageId++;
    pageIds.set(page, id);
  }
  return id;
}

function normalize(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function redact(value) {
  return String(value ?? "")
    .replace(/cs_(live|test)_[A-Za-z0-9_-]+/g, "cs_$1_[REDACTED]")
    .replace(/#fid[^\s"'<>]+/g, "#fid[REDACTED]")
    .replace(/(checkout\/openai_llc\/)[A-Za-z0-9_-]+/g, "$1[REDACTED]");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (browser) {
    try {
      if (typeof browser.disconnect === "function") {
        await browser.disconnect();
      }
    } catch {}
    browser = null;
  }

  console.log(JSON.stringify({
    type: "shutdown",
    reason,
    time: iso(Date.now()),
  }, null, 2));
}

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
}
