const checkoutCookieUrls = [
  "https://chatgpt.com",
  "https://pay.openai.com",
  "https://checkout.stripe.com",
  "https://js.stripe.com",
  "https://m.stripe.network",
];

export async function createAutomationContext(browser, useIsolatedContext, emit = null) {
  if (useIsolatedContext) {
    try {
      const context = await browser.newContext({ viewport: null });
      emit?.("status", "CDP context: created isolated browser context.");
      return { context, isolated: true };
    } catch (error) {
      emit?.("warn", `CDP context: isolated context unavailable, falling back to default context: ${firstLine(error)}`);
    }
  }

  const context = browser.contexts()[0] || await browser.newContext({ viewport: null });
  emit?.("status", "CDP context: using default browser context.");
  return { context, isolated: false };
}

export async function cleanupCdpContext(browser, context, activePage, options = {}) {
  if (!context) return;
  const emit = options.emit || null;

  if (options.closePagesOnFinish === false) {
    emit?.("status", "CDP cleanup: keeping checkout page open by request.");
    return;
  }

  if (options.isolatedContext) {
    await ensureBrowserBlankPage(browser, context, emit);
    await context.close().then(() => {
      emit?.("status", "CDP cleanup: isolated context closed.");
    }).catch(error => {
      emit?.("warn", `CDP cleanup: isolated context close failed: ${firstLine(error)}`);
    });
    return;
  }

  await clearCheckoutCookies(context, emit);
  await closeCheckoutPages(context, activePage, emit);
}

export async function clearCheckoutCookies(context, emit = null) {
  const cookies = await context.cookies(checkoutCookieUrls).catch(() => []);
  const names = [...new Set(cookies.map(cookie => cookie.name))];

  if (names.length === 0) {
    emit?.("status", "CDP cleanup: no checkout cookies found.");
    return;
  }

  for (const name of names) {
    await context.clearCookies({ name }).catch(() => {});
  }

  emit?.("status", `CDP cleanup: cleared ${names.length} checkout cookie names.`);
}

export async function closeCheckoutPages(context, activePage, emit = null) {
  const blankPage = await ensureBlankPage(context);
  const pages = [...context.pages()];
  let closed = 0;

  emit?.("status", "CDP cleanup: blank tab ready.");

  for (const page of pages) {
    if (page === blankPage) continue;
    if (!shouldClosePage(page, activePage)) continue;
    await page.close({ runBeforeUnload: false }).then(() => { closed += 1; }).catch(() => {});
  }

  emit?.("status", `CDP cleanup: closed ${closed} checkout page(s).`);
}

export async function ensureBlankPage(context) {
  const blankPage = context.pages().find(page => !page.isClosed?.() && page.url() === "about:blank");
  if (blankPage) return blankPage;

  const page = await context.newPage();
  await maximizePageWindow(page);
  await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5_000 }).catch(() => {});
  return page;
}

export async function ensureBrowserBlankPage(browser, skipContext = null, emit = null) {
  const existingContext = browser.contexts().find(context => (
    context !== skipContext
    && context.pages().some(page => !page.isClosed?.() && page.url() === "about:blank")
  ));
  const context = existingContext
    || browser.contexts().find(candidate => candidate !== skipContext)
    || await browser.newContext({ viewport: null });

  await ensureBlankPage(context);
  emit?.("status", "CDP cleanup: blank tab ready.");
  return context;
}

export async function maximizePageWindow(page, emit = null) {
  const session = await page.context().newCDPSession(page).catch(() => null);
  if (!session) return;

  try {
    const { windowId } = await session.send("Browser.getWindowForTarget");
    try {
      await session.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "maximized" },
      });
      emit?.("status", "CDP window: maximized current page.");
    } catch {
      const bounds = await page.evaluate(() => ({
        left: 0,
        top: 0,
        width: window.screen?.availWidth || window.screen?.width || 1440,
        height: window.screen?.availHeight || window.screen?.height || 1000,
      })).catch(() => ({ left: 0, top: 0, width: 1440, height: 1000 }));
      await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } }).catch(() => {});
      await session.send("Browser.setWindowBounds", { windowId, bounds });
      emit?.("status", `CDP window: resized current page to ${bounds.width}x${bounds.height}.`);
    }
  } catch (error) {
    emit?.("warn", `CDP window: maximize skipped: ${firstLine(error)}`);
  } finally {
    await session.detach().catch(() => {});
  }
}

export function shouldClosePage(page, activePage) {
  if (page === activePage) return true;
  return isCheckoutPageUrl(page.url());
}

export function isCheckoutPageUrl(url) {
  return /pay\.openai\.com\/c\/pay|chatgpt\.com\/checkout\/openai_llc|checkout\.stripe\.com/.test(String(url || ""));
}

function firstLine(error) {
  return String(error?.message || error || "unknown error").split("\n")[0];
}
