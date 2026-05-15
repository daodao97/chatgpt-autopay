import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";

loadEnvFile(".env");
const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
const cdpUrl = process.env.CDP_URL || `http://127.0.0.1:8080/api/profiles/${profileId}/cdp`;
const browser = await chromium.connectOverCDP(cdpUrl);

try {
  const page = browser.contexts().flatMap(c => c.pages()).find(p => /chatgpt\.com\/checkout\/openai_llc/.test(p.url()));
  if (!page) throw new Error("No ChatGPT checkout page found");
  const rows = [];
  for (const [frameIndex, frame] of page.frames().entries()) {
    const items = await frame.locator('button, [role="button"], input[type="submit"], button[type="submit"]').evaluateAll(elements => elements.map((el, index) => {
      const rect = el.getBoundingClientRect();
      const attrs = {};
      for (const attr of el.getAttributeNames()) {
        if (/^(id|type|role|aria-label|aria-disabled|data-testid|data-test|data-qa|class|disabled)$/i.test(attr)) attrs[attr] = el.getAttribute(attr);
      }
      const style = getComputedStyle(el);
      return {
        index,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        attrs,
        visible: !!(rect.width || rect.height || el.getClientRects().length) && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0',
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      };
    })).catch(error => [{ error: error.message }]);
    if (items.length) rows.push({ frameIndex, title: await frame.title().catch(() => ''), items });
  }
  console.log(JSON.stringify(rows, null, 2));
} finally {
  if (typeof browser.disconnect === "function") await browser.disconnect();
}

function loadEnvFile(path) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
}
