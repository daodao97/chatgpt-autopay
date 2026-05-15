import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";

loadEnvFile(".env");
const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
const cdpUrl = process.env.CDP_URL || `http://127.0.0.1:8080/api/profiles/${profileId}/cdp`;
const browser = await chromium.connectOverCDP(cdpUrl);

try {
  const page = browser.contexts().flatMap(c => c.pages()).find(p => /chatgpt\.com\/checkout\/openai_llc/.test(p.url()));
  if (!page) throw new Error("No ChatGPT checkout page found");
  const data = await page.evaluate(() => {
    function textOf(el) { return (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim(); }
    function attrsOf(el) {
      const attrs = {};
      for (const attr of el.getAttributeNames()) {
        if (/^(id|role|aria-|data-|type|class|value)$/i.test(attr)) attrs[attr] = /value/i.test(attr) ? "[REDACTED]" : el.getAttribute(attr);
      }
      return attrs;
    }
    function visible(el) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return !!(r.width || r.height || el.getClientRects().length) && s.display !== "none" && s.visibility !== "hidden";
    }
    const radios = Array.from(document.querySelectorAll('[role="radio"], input[type="radio"], #chatgptprolite, #chatgptpro'));
    const bodyText = textOf(document.body);
    return {
      title: document.title,
      selected: radios.filter(el => el.getAttribute("aria-checked") === "true" || el.checked).map(el => ({ tag: el.tagName.toLowerCase(), text: textOf(el), attrs: attrsOf(el), visible: visible(el) })),
      plans: radios.map(el => ({ tag: el.tagName.toLowerCase(), text: textOf(el), attrs: attrsOf(el), visible: visible(el) })),
      amountCandidates: Array.from(new Set((bodyText.match(/(?:E£|US\$|\$|€|£|₱|₹)\s?\d[\d,.]*(?:\/\w+)?/g) || []))),
      bodyLines: bodyText.split(/(?=\b(?:5x|20x|Plus|Pro|Subscribe|Total|Due|E£|US\$|\$))/).map(s => s.trim()).filter(Boolean).slice(0, 80),
    };
  });
  console.log(JSON.stringify(data, null, 2));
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
