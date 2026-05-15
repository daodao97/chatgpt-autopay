import { chromium } from "playwright";
import fs from "node:fs/promises";

const CLOAK_API = process.env.CLOAK_API || "http://127.0.0.1:8080/api/profiles";
const OUT_DIR = process.env.OUT_DIR || "artifacts/pay-dom";
const PAGE_HINT = process.env.PAGE_HINT || "pay.openai.com/c/pay";

await fs.mkdir(OUT_DIR, { recursive: true });

const secretPatterns = [
  [/cs_(live|test)_[A-Za-z0-9_-]+/g, "cs_$1_[REDACTED]"],
  [/#fid[^\s\"'<>]+/g, "#fid[REDACTED]"],
  [/(client_secret|payment_intent|setup_intent|session|secret|key|token)=([^&\s\"'<>]+)/gi, "$1=[REDACTED]"],
  [/([?&](?:url|return_url|redirect_url)=)[^&\s\"'<>]+/gi, "$1[REDACTED]"],
];

function redact(value) {
  let text = String(value ?? "");
  for (const [pattern, replacement] of secretPatterns) text = text.replace(pattern, replacement);
  return text;
}

function normalizeText(value, max = 160) {
  return redact(String(value ?? "").replace(/\s+/g, " ").trim()).slice(0, max);
}

function pickProfileId(profile) {
  return profile?.id || profile?.profileId || profile?.uuid;
}

async function getProfiles() {
  const res = await fetch(CLOAK_API);
  if (!res.ok) throw new Error(`Cloak profiles API returned ${res.status} ${res.statusText}`);
  const json = await res.json();
  const profiles = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : Array.isArray(json?.profiles) ? json.profiles : [];
  return profiles.filter(p => pickProfileId(p));
}

async function withBrowser(profile, fn) {
  const id = pickProfileId(profile);
  const browser = await chromium.connectOverCDP(`${CLOAK_API}/${id}/cdp`);
  try {
    return await fn(browser, profile);
  } finally {
    if (typeof browser.disconnect === "function") await browser.disconnect();
  }
}

async function findPayPage(profiles) {
  const seen = [];
  for (const profile of profiles) {
    const id = pickProfileId(profile);
    try {
      const result = await withBrowser(profile, async browser => {
        const contexts = browser.contexts();
        const pages = contexts.flatMap(context => context.pages());
        const tabs = [];
        for (const [index, page] of pages.entries()) {
          const url = page.url();
          const title = await page.title().catch(() => "");
          tabs.push({ profileId: id, profileName: profile.name, index, title: normalizeText(title), url: redact(url) });
          if (url.includes(PAGE_HINT)) return { page, tabs, browserHeld: browser };
        }
        return { page: null, tabs };
      });
      seen.push(...result.tabs);
      if (result.page) return { profile, pageInfo: result.tabs.find(t => t.url.includes(PAGE_HINT)), seen };
    } catch (error) {
      seen.push({ profileId: id, profileName: profile.name, error: error.message });
    }
  }
  return { profile: null, pageInfo: null, seen };
}

async function extractFromPage(page) {
  try { await page.waitForLoadState("domcontentloaded", { timeout: 8000 }); } catch {}
  try { await page.waitForLoadState("networkidle", { timeout: 8000 }); } catch {}

  const pageMeta = {
    title: normalizeText(await page.title().catch(() => "")),
    url: redact(page.url()),
    frameCount: page.frames().length,
  };

  const frames = [];
  const fields = [];
  const domStructures = [];

  for (const [frameIndex, frame] of page.frames().entries()) {
    const frameMeta = {
      frameIndex,
      name: normalizeText(frame.name(), 120),
      title: normalizeText(await frame.title().catch(() => ""), 120),
      url: redact(frame.url()),
    };

    const structure = await frame.evaluate(() => {
      const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
      const keepAttrs = new Set([
        "id", "name", "type", "role", "autocomplete", "placeholder", "aria-label", "aria-labelledby",
        "aria-describedby", "data-testid", "data-test", "data-qa", "data-automation", "data-element",
        "for", "href", "src", "title", "required", "disabled", "checked", "aria-hidden", "aria-expanded"
      ]);
      const sensitiveAttr = /value|token|secret|session|client|key|href|src/i;
      function attrsFor(el) {
        const attrs = {};
        for (const attr of el.getAttributeNames()) {
          if (!keepAttrs.has(attr) && !attr.startsWith("data-")) continue;
          const raw = el.getAttribute(attr) ?? "";
          attrs[attr] = sensitiveAttr.test(attr) ? raw.slice(0, 240) : raw.slice(0, 240);
        }
        return attrs;
      }
      function labelFor(el) {
        if (el.id) {
          const label = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (label?.innerText) return label.innerText.replace(/\s+/g, " ").trim();
        }
        const parentLabel = el.closest("label");
        if (parentLabel?.innerText) return parentLabel.innerText.replace(/\s+/g, " ").trim();
        return "";
      }
      function walk(node, depth = 0) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent.replace(/\s+/g, " ").trim();
          return text ? { type: "text", text: text.slice(0, 120) } : null;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return null;
        const el = node;
        if (skipTags.has(el.tagName)) return { tag: el.tagName.toLowerCase(), skipped: true };
        const item = { tag: el.tagName.toLowerCase() };
        const attrs = attrsFor(el);
        if (Object.keys(attrs).length) item.attrs = attrs;
        const label = /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(el.tagName) ? labelFor(el) : "";
        if (label) item.label = label.slice(0, 160);
        if (/^(BUTTON|A|OPTION|SUMMARY)$/.test(el.tagName)) {
          const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
          if (text) item.text = text.slice(0, 160);
        }
        if (depth < 80) {
          const children = [];
          for (const child of el.childNodes) {
            const childItem = walk(child, depth + 1);
            if (childItem) children.push(childItem);
          }
          if (children.length) item.children = children;
        }
        return item;
      }
      return walk(document.documentElement);
    }).catch(error => ({ error: error.message }));

    const frameFields = await frame.locator("input, select, textarea, button").evaluateAll((els) => els.map((el, index) => {
      const labelText = (() => {
        if (el.id) {
          const label = el.ownerDocument.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (label?.innerText) return label.innerText.trim();
        }
        const parentLabel = el.closest("label");
        if (parentLabel?.innerText) return parentLabel.innerText.trim();
        return "";
      })();
      const attrs = {};
      for (const attr of el.getAttributeNames()) {
        if (/^(id|name|type|autocomplete|placeholder|aria-label|aria-labelledby|aria-describedby|data-testid|data-test|data-qa|data-automation|data-element|role|required|disabled|checked)$/i.test(attr)) {
          attrs[attr] = el.getAttribute(attr);
        }
      }
      const optionCount = el.tagName === "SELECT" ? el.options.length : undefined;
      const options = el.tagName === "SELECT" ? Array.from(el.options).slice(0, 80).map(o => ({ value: o.value, label: o.label || o.textContent, selected: o.selected })) : undefined;
      const rect = el.getBoundingClientRect();
      return {
        index,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 180),
        labelText,
        attrs,
        visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length),
        disabled: !!el.disabled,
        optionCount,
        options,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      };
    })).catch(error => [{ error: error.message }]);

    frames.push({ ...frameMeta, fieldCount: frameFields.length });
    domStructures.push({ ...frameMeta, dom: structure });
    for (const field of frameFields) {
      fields.push({ ...frameMeta, ...field });
    }
  }

  return { pageMeta, frames, fields, domStructures };
}

function redactDeep(value) {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, val] of Object.entries(value)) {
    if (/value|token|secret|session|client|key/i.test(key) && typeof val === "string") result[key] = redact(val).slice(0, 80);
    else result[key] = redactDeep(val);
  }
  return result;
}

function cssEscape(value) {
  return String(value).replace(/[^a-zA-Z0-9_-]/g, char => `\\${char}`);
}

function selectorCandidates(field) {
  const attrs = field.attrs || {};
  const candidates = [];
  const q = s => JSON.stringify(String(s));
  for (const key of ["data-testid", "data-test", "data-qa", "data-automation", "data-element"]) {
    if (attrs[key]) candidates.push(`[${key}=${q(attrs[key])}]`);
  }
  if (attrs.id) candidates.push(`#${cssEscape(attrs.id)}`);
  if (attrs.name) candidates.push(`${field.tag}[name=${q(attrs.name)}]`);
  if (attrs.autocomplete) candidates.push(`${field.tag}[autocomplete=${q(attrs.autocomplete)}]`);
  if (attrs["aria-label"]) candidates.push(`getByLabel(${q(attrs["aria-label"])})`);
  if (attrs.placeholder) candidates.push(`getByPlaceholder(${q(attrs.placeholder)})`);
  if (field.labelText) candidates.push(`getByLabel(${q(field.labelText)})`);
  if (field.tag === "button" && field.text) candidates.push(`getByRole("button", { name: ${q(field.text)} })`);
  return [...new Set(candidates)];
}

const profiles = await getProfiles();
const found = await findPayPage(profiles);
if (!found.profile) {
  await fs.writeFile(`${OUT_DIR}/open-tabs-redacted.json`, JSON.stringify(redactDeep(found.seen), null, 2));
  console.log(JSON.stringify({ ok: false, reason: `No open tab matched ${PAGE_HINT}`, openTabsPath: `${OUT_DIR}/open-tabs-redacted.json`, openTabs: found.seen }, null, 2));
  process.exit(2);
}

const profileId = pickProfileId(found.profile);
const result = await withBrowser(found.profile, async browser => {
  const pages = browser.contexts().flatMap(context => context.pages());
  const page = pages.find(p => p.url().includes(PAGE_HINT));
  if (!page) throw new Error("Pay page disappeared before extraction");
  return await extractFromPage(page);
});

const safe = redactDeep(result);
const recommendedSelectors = safe.fields.map(field => ({
  frameIndex: field.frameIndex,
  frameUrl: field.url,
  tag: field.tag,
  labelText: field.labelText,
  text: field.text,
  attrs: field.attrs,
  visible: field.visible,
  disabled: field.disabled,
  selectorCandidates: selectorCandidates(field),
}));

await fs.writeFile(`${OUT_DIR}/page-meta.json`, JSON.stringify(safe.pageMeta, null, 2));
await fs.writeFile(`${OUT_DIR}/frames.json`, JSON.stringify(safe.frames, null, 2));
await fs.writeFile(`${OUT_DIR}/fields.json`, JSON.stringify(safe.fields, null, 2));
await fs.writeFile(`${OUT_DIR}/dom-structure-redacted.json`, JSON.stringify(safe.domStructures, null, 2));
await fs.writeFile(`${OUT_DIR}/recommended-selectors.json`, JSON.stringify(recommendedSelectors, null, 2));

console.log(JSON.stringify({
  ok: true,
  profile: { id: profileId, name: found.profile.name, status: found.profile.status },
  pageMeta: safe.pageMeta,
  paths: {
    pageMeta: `${OUT_DIR}/page-meta.json`,
    frames: `${OUT_DIR}/frames.json`,
    fields: `${OUT_DIR}/fields.json`,
    domStructure: `${OUT_DIR}/dom-structure-redacted.json`,
    recommendedSelectors: `${OUT_DIR}/recommended-selectors.json`,
  },
  frames: safe.frames,
  selectorPreview: recommendedSelectors.filter(f => f.visible || f.selectorCandidates.length).slice(0, 120),
}, null, 2));
