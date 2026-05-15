import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";

loadEnvFile(".env");

const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
const cdpUrl = process.env.CDP_URL || `http://127.0.0.1:8080/api/profiles/${profileId}/cdp`;
const browser = await chromium.connectOverCDP(cdpUrl);

try {
  const rows = [];
  for (const [contextIndex, context] of browser.contexts().entries()) {
    for (const [pageIndex, page] of context.pages().entries()) {
      const url = page.url();
      const hasCard = await page.locator("#cardNumber").count().catch(() => 0);
      const hasSubmit = await page.locator('[data-testid="hosted-payment-submit-button"]').count().catch(() => 0);
      const hasCardAccordion = await page.locator('[data-testid="card-accordion-item"]').count().catch(() => 0);
      rows.push({
        contextIndex,
        pageIndex,
        title: await page.title().catch(() => ""),
        url: redact(url),
        hasCard,
        hasSubmit,
        hasCardAccordion,
      });
    }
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
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
}

function redact(value) {
  return String(value)
    .replace(/cs_(live|test)_[A-Za-z0-9_-]+/g, "cs_$1_[REDACTED]")
    .replace(/(checkout\/openai_llc\/)[A-Za-z0-9_-]+/g, "$1[REDACTED]")
    .replace(/#fid[^\s"']+/g, "#fid[REDACTED]");
}
