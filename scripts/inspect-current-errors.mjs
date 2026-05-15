import { chromium } from "playwright";

const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
const cdpUrl = process.env.CDP_URL || `http://127.0.0.1:8080/api/profiles/${profileId}/cdp`;
const pageHint = process.env.PAGE_HINT || "pay.openai.com/c/pay";

function redact(value) {
  return String(value ?? "")
    .replace(/cs_(live|test)_[A-Za-z0-9_-]+/g, "cs_$1_[REDACTED]")
    .replace(/#fid[^\s\"']+/g, "#fid[REDACTED]");
}

const browser = await chromium.connectOverCDP(cdpUrl);
try {
  const page = browser.contexts().flatMap(context => context.pages()).find(p => p.url().includes(pageHint));
  if (!page) throw new Error(`No open page matched ${pageHint}`);

  const result = [];
  for (const [frameIndex, frame] of page.frames().entries()) {
    const frameResult = await frame.evaluate(() => {
      function cssEscape(value) {
        if (globalThis.CSS?.escape) return globalThis.CSS.escape(value);
        return String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`);
      }
      function q(value) {
        return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      }
      function textOf(element) {
        return (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
      }
      function isVisible(element) {
        if (!(element instanceof Element)) return false;
        const style = getComputedStyle(element);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }
      function selectorFor(element) {
        if (!(element instanceof Element)) return "";
        if (element.id) return `#${cssEscape(element.id)}`;
        for (const attr of ["data-testid", "data-test", "data-qa", "data-field", "data-max-width", "name", "autocomplete", "aria-label", "role"]) {
          const value = element.getAttribute(attr);
          if (value) return `${element.tagName.toLowerCase()}[${attr}="${q(value)}"]`;
        }
        const parts = [];
        let current = element;
        while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.documentElement && parts.length < 6) {
          const siblings = Array.from(current.parentElement?.children || []).filter(s => s.tagName === current.tagName);
          const nth = siblings.length > 1 ? `:nth-of-type(${siblings.indexOf(current) + 1})` : "";
          parts.unshift(`${current.tagName.toLowerCase()}${nth}`);
          current = current.parentElement;
        }
        return parts.join(" > ");
      }

      const candidates = [];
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
        '[data-qa*="FormField" i]',
        '[data-qa*="FormFieldGroup" i]',
      ];

      for (const selector of selectors) {
        for (const element of document.querySelectorAll(selector)) {
          const text = textOf(element);
          if (!text && !element.matches('[aria-invalid="true"]')) continue;
          candidates.push({
            matchedBy: selector,
            selector: selectorFor(element),
            tag: element.tagName.toLowerCase(),
            text: text.slice(0, 500),
            visible: isVisible(element),
            attrs: Object.fromEntries(Array.from(element.attributes).filter(attr => /^(id|class|role|aria-|data-|name|autocomplete|placeholder|type)/.test(attr.name)).map(attr => [attr.name, attr.value])),
          });
        }
      }

      for (const field of document.querySelectorAll('input, select, textarea')) {
        const describedBy = (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
        const describedTexts = describedBy.map(id => document.getElementById(id)).filter(Boolean).map(element => ({ selector: selectorFor(element), text: textOf(element), visible: isVisible(element) })).filter(item => item.text);
        if (field.getAttribute('aria-invalid') === 'true' || describedTexts.length) {
          candidates.push({
            matchedBy: 'field-describedby',
            selector: selectorFor(field),
            tag: field.tagName.toLowerCase(),
            text: describedTexts.map(item => item.text).join(' | '),
            describedTexts,
            visible: isVisible(field),
            attrs: Object.fromEntries(Array.from(field.attributes).filter(attr => /^(id|class|role|aria-|data-|name|autocomplete|placeholder|type)/.test(attr.name)).map(attr => [attr.name, attr.value])),
          });
        }
      }

      return candidates;
    }).catch(error => [{ matchedBy: 'frame-error', selector: '', text: error.message, visible: false, attrs: {} }]);

    if (frameResult.length) {
      result.push({ frameIndex, frameUrl: redact(frame.url()), items: frameResult });
    }
  }

  console.log(JSON.stringify(result, null, 2));
} finally {
  if (typeof browser.disconnect === "function") await browser.disconnect();
}
