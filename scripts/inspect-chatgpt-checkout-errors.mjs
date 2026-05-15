import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";

loadEnvFile(".env");
const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
const cdpUrl = process.env.CDP_URL || `http://127.0.0.1:8080/api/profiles/${profileId}/cdp`;
const browser = await chromium.connectOverCDP(cdpUrl);

try {
  const page = browser.contexts().flatMap(c => c.pages()).find(p => /chatgpt\.com\/checkout\/openai_llc/.test(p.url()));
  if (!page) throw new Error("No ChatGPT checkout page found");
  const errors = [];

  for (const [frameIndex, frame] of page.frames().entries()) {
    const items = await frame.evaluate(() => {
      function cssEscape(value) { return globalThis.CSS?.escape ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, c => `\\${c}`); }
      function q(value) { return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }
      function textOf(el) { return (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim(); }
      function visible(el) {
        if (!(el instanceof Element)) return false;
        if (el.closest('[aria-hidden="true"]')) return false;
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }
      function selectorFor(el) {
        if (!(el instanceof Element)) return "";
        if (el.id) return `#${cssEscape(el.id)}`;
        for (const attr of ["data-testid", "data-test", "data-qa", "name", "autocomplete", "aria-label", "role", "class"]) {
          const value = el.getAttribute(attr);
          if (value) return `${el.tagName.toLowerCase()}[${attr}="${q(value.slice(0, 120))}"]`;
        }
        const parts = [];
        let cur = el;
        while (cur && cur.nodeType === Node.ELEMENT_NODE && cur !== document.documentElement && parts.length < 7) {
          const sibs = Array.from(cur.parentElement?.children || []).filter(s => s.tagName === cur.tagName);
          const nth = sibs.length > 1 ? `:nth-of-type(${sibs.indexOf(cur) + 1})` : "";
          parts.unshift(`${cur.tagName.toLowerCase()}${nth}`);
          cur = cur.parentElement;
        }
        return parts.join(" > ");
      }
      function labelFor(field) {
        if (field.id) {
          const label = document.querySelector(`label[for="${cssEscape(field.id)}"]`);
          if (label && textOf(label)) return textOf(label);
        }
        const label = field.closest("label");
        return label ? textOf(label) : "";
      }
      function described(field) {
        return (field.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean)
          .map(id => document.getElementById(id)).filter(Boolean)
          .map(el => ({ selector: selectorFor(el), text: textOf(el), visible: visible(el) }))
          .filter(item => item.text);
      }
      const selectors = [
        '[role="alert"]',
        '[aria-live]',
        '[aria-invalid="true"]',
        '[data-testid*="error" i]',
        '[data-test*="error" i]',
        '[data-qa*="error" i]',
        '[id*="error" i]',
        '[class*="error" i]',
        '[class*="invalid" i]',
      ];
      const out = [];
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          const text = textOf(el);
          if (!text && !el.matches('[aria-invalid="true"]')) continue;
          out.push({ matchedBy: selector, selector: selectorFor(el), tag: el.tagName.toLowerCase(), text, visible: visible(el), label: el.matches('input,select,textarea') ? labelFor(el) : "", describedTexts: el.matches('input,select,textarea') ? described(el) : [] });
        }
      }
      return out;
    }).catch(error => [{ matchedBy: "frame-error", selector: "", tag: "", text: error.message, visible: false }]);
    if (items.length) errors.push({ frameIndex, title: await frame.title().catch(() => ""), url: redact(frame.url()), items });
  }
  console.log(JSON.stringify(errors, null, 2));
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
function redact(value) {
  return String(value).replace(/(checkout\/openai_llc\/)[A-Za-z0-9_-]+/g, "$1[REDACTED]");
}
