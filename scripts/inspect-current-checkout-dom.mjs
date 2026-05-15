import { chromium } from "playwright";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";

loadEnvFile(".env");

const profileId = process.env.PROFILE_ID || "f4bff03d-898b-4cda-896b-8add04a3c04e";
const cdpUrl = process.env.CDP_URL || `http://127.0.0.1:8080/api/profiles/${profileId}/cdp`;
const outDir = "artifacts/current-checkout";
mkdirSync(outDir, { recursive: true });

const browser = await chromium.connectOverCDP(cdpUrl);
try {
  const pages = browser.contexts().flatMap(context => context.pages());
  const page = pages.find(p => /chatgpt\.com\/checkout\/openai_llc|pay\.openai\.com\/c\/pay/.test(p.url())) || pages[0];
  if (!page) throw new Error("No page found");

  await page.waitForLoadState("domcontentloaded", { timeout: 10000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(3000);

  const frames = [];
  const fields = [];
  const doms = [];

  for (const [frameIndex, frame] of page.frames().entries()) {
    const frameMeta = {
      frameIndex,
      name: frame.name(),
      title: await frame.title().catch(() => ""),
      url: redact(frame.url()),
    };

    const frameFields = await frame.locator('input, select, textarea, button, [role="button"], [role="radio"], [role="combobox"]').evaluateAll(elements => elements.map((el, index) => {
      function textOf(node) { return (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim(); }
      function labelFor(element) {
        if (element.id) {
          const label = element.ownerDocument.querySelector(`label[for="${CSS.escape(element.id)}"]`);
          if (label) return textOf(label);
        }
        const parentLabel = element.closest("label");
        if (parentLabel) return textOf(parentLabel);
        return "";
      }
      const attrs = {};
      for (const attr of el.getAttributeNames()) {
        if (/^(id|name|type|role|autocomplete|placeholder|aria-label|aria-labelledby|aria-describedby|aria-checked|aria-selected|data-testid|data-test|data-qa|data-value|value|class|disabled|required)$/i.test(attr)) {
          const v = el.getAttribute(attr);
          attrs[attr] = /value/i.test(attr) ? "[REDACTED]" : v;
        }
      }
      const rect = el.getBoundingClientRect();
      return {
        index,
        tag: el.tagName.toLowerCase(),
        text: textOf(el).slice(0, 300),
        labelText: labelFor(el).slice(0, 300),
        attrs,
        visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
        disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      };
    })).catch(error => [{ error: error.message }]);

    const dom = await frame.evaluate(() => {
      const keepAttrs = /^(id|name|type|role|autocomplete|placeholder|aria-label|aria-labelledby|aria-describedby|aria-checked|aria-selected|data-testid|data-test|data-qa|data-value|class|href|src|title|for|disabled|required)$/i;
      const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
      function textOf(node) { return (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim(); }
      function walk(node, depth = 0) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent.replace(/\s+/g, " ").trim();
          return text ? { type: "text", text: text.slice(0, 160) } : null;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return null;
        const el = node;
        if (skip.has(el.tagName)) return { tag: el.tagName.toLowerCase(), skipped: true };
        const item = { tag: el.tagName.toLowerCase() };
        const attrs = {};
        for (const attr of el.getAttributeNames()) {
          if (keepAttrs.test(attr)) attrs[attr] = /href|src/i.test(attr) ? "[REDACTED]" : String(el.getAttribute(attr)).slice(0, 240);
        }
        if (Object.keys(attrs).length) item.attrs = attrs;
        if (/^(BUTTON|A|OPTION|SUMMARY)$/.test(el.tagName) || el.getAttribute("role")) {
          const text = textOf(el);
          if (text) item.text = text.slice(0, 240);
        }
        if (depth < 80) {
          const children = [];
          for (const child of el.childNodes) {
            const c = walk(child, depth + 1);
            if (c) children.push(c);
          }
          if (children.length) item.children = children;
        }
        return item;
      }
      return walk(document.documentElement);
    }).catch(error => ({ error: error.message }));

    frames.push({ ...frameMeta, fieldCount: frameFields.length });
    for (const field of frameFields) fields.push({ ...frameMeta, ...field });
    doms.push({ ...frameMeta, dom });
  }

  const result = {
    page: { title: await page.title().catch(() => ""), url: redact(page.url()), frameCount: page.frames().length },
    frames,
    fields,
  };

  writeFileSync(`${outDir}/summary.json`, JSON.stringify(result, null, 2));
  writeFileSync(`${outDir}/dom.json`, JSON.stringify(doms, null, 2));
  console.log(JSON.stringify(result, null, 2));
  console.log(`Saved ${outDir}/summary.json and ${outDir}/dom.json`);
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
