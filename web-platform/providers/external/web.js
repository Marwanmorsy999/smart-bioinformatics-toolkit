// General web lookup: search, and reading one public page as text.
//
// web.read only opens an address that the researcher wrote or that a lookup in
// the same turn returned. The model therefore cannot be talked into sending
// conversation content to an address of its own making. Requests are plain GETs
// without cookies or credentials, to public HTTPS hosts on the default port.

import {
  asArray, asObject, assertInput, clampInt, ExternalServiceError, EXTERNAL_USER_AGENT, nowIso,
  plainText, requestExternal, resolveFetcher, safeString, timeoutFrom
} from "./contract.js";
import { createAdapter as createNineRouter } from "../ninerouter/index.js";

export const SERVICE_ID = "web";
const SEARCH = "web.search";
const READ = "web.read";
const MAX_PAGE_BYTES = 1_500_000;
const PART_CHARS = 7000;
const MAX_REDIRECTS = 4;

const fail = (tool, code, message, extra = {}) =>
  new ExternalServiceError({ service: SERVICE_ID, tool, code, message, ...extra });

/** A public web address in canonical form, or null. */
export function publicWebUrl(value) {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (url.protocol === "http:" && !url.port) url.protocol = "https:";
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  // IP addresses (URL() normalizes every numeric spelling), single-label and
  // private-use names are never public pages.
  if (!host.includes(".") || host.includes(":") || /^[\d.]+$/.test(host)) return null;
  if (/\.(?:local|localhost|internal|intranet|lan|home|corp|test|invalid|onion|arpa)$/.test(host)) return null;
  url.hash = "";
  return url.href;
}

/** Every public address written in a text. */
export function webUrlsIn(text) {
  const found = String(text ?? "").match(/\bhttps?:\/\/[^\s<>"'`\\]+/gi) ?? [];
  return found.flatMap((raw) => {
    const trimmed = raw.replace(/[.,;:!?*_\]}]+$/, "").replace(/\)+$/, (end) => (raw.includes("(") ? end : ""));
    return [publicWebUrl(raw), publicWebUrl(trimmed)].filter(Boolean);
  });
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…" };
const decodeEntities = (text) => text.replace(/&(#x?[0-9a-f]{1,6}|[a-z]{2,8});/gi, (whole, name) => {
  if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
  const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
  return code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
});
const SKIPPED = new Set(["script", "style", "noscript", "template", "svg", "head", "nav", "footer", "iframe"]);
const INLINE = new Set(["a", "b", "i", "em", "strong", "span", "sub", "sup", "code", "abbr", "small", "u", "mark", "time", "cite", "q"]);

/** Readable text and links of an HTML page, in one pass over the source. */
export function htmlToText(html, base) {
  const lower = html.toLowerCase();
  const titleStart = lower.indexOf("<title");
  const titleEnd = titleStart < 0 ? -1 : lower.indexOf("</title", titleStart);
  const title = titleEnd < 0 ? "" : html.slice(html.indexOf(">", titleStart) + 1, titleEnd);
  const parts = [];
  const links = new Map();
  // Remembered so that a page of unclosed tags cannot make the search repeat.
  const unclosed = new Set();
  let anchors = 0;
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) { parts.push(html.slice(at)); break; }
    parts.push(html.slice(at, open));
    if (lower.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open);
      at = end < 0 ? html.length : end + 3;
      continue;
    }
    const name = /^<\/?([a-z][a-z0-9]*)/.exec(lower.slice(open, open + 20))?.[1];
    if (!name) { parts.push("<"); at = open + 1; continue; }
    const close = html.indexOf(">", open);
    if (close < 0) break;
    at = close + 1;
    if (SKIPPED.has(name) && lower[open + 1] !== "/" && html[close - 1] !== "/") {
      const end = unclosed.has(name) ? -1 : lower.indexOf(`</${name}`, at);
      if (end < 0) {
        unclosed.add(name);
        if (name === "script" || name === "style") break;
        continue;
      }
      const endClose = html.indexOf(">", end);
      at = endClose < 0 ? html.length : endClose + 1;
      parts.push("\n");
      continue;
    }
    if (name === "a" && lower[open + 1] !== "/" && (anchors += 1) <= 200 && links.size < 40) {
      const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html.slice(open, close));
      const raw = decodeEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? "");
      let target = null;
      try { target = raw && !raw.startsWith("#") ? publicWebUrl(new URL(raw, base)) : null; } catch { /* not a link */ }
      if (target) {
        const label = plainText(decodeEntities(html.slice(at, at + 200).split(/<\/a/i)[0]), 100);
        if (label && !links.has(target)) links.set(target, label);
      }
    }
    if (!INLINE.has(name)) parts.push("\n");
  }
  const text = decodeEntities(parts.join("")).replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{2,}/g, "\n\n").trim();
  return { title: plainText(decodeEntities(title), 200), text, links: [...links].map(([url, label]) => ({ url, label })) };
}

async function readCapped(response) {
  const reader = response.body?.getReader();
  if (!reader) return { text: "", cut: false };
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), cut: false };
    bytes += value.length;
    text += decoder.decode(value, { stream: true });
    if (bytes > MAX_PAGE_BYTES) { await reader.cancel().catch(() => {}); return { text, cut: true }; }
  }
}

export function createWebAdapter(env = {}) {
  const disabled = env?.EXTERNAL_WEB_ENABLED === "false";
  const timeoutMs = timeoutFrom(env);

  async function search(args = {}, deps = {}) {
    const query = safeString(args.query, 300);
    assertInput(query.length >= 2, { service: SERVICE_ID, tool: SEARCH, message: "A search query is required." });
    const limit = clampInt(args.limit, { fallback: 6, min: 1, max: 10 });
    const router = createNineRouter(env, deps.fetch ? { fetch: deps.fetch } : {});
    const found = await router.webSearch({ query, limit }, { signal: deps.signal, timeoutMs });
    if (found.results.length) {
      return { scope: "general web", results: found.results,
        provenance: { service: SERVICE_ID, source: `Web search (${found.provider})`, url: null, retrieved_at: nowIso(deps.now) } };
    }
    // No general search provider answered: say so and search Wikipedia instead.
    const url = `https://en.wikipedia.org/w/api.php?${new URLSearchParams({ action: "query", list: "search", format: "json", srsearch: query, srlimit: String(limit) })}`;
    const { data } = await requestExternal({
      service: SERVICE_ID, tool: SEARCH, fetcher: resolveFetcher(env, deps), url, timeoutMs, attempts: 2, signal: deps.signal
    });
    const results = asArray(asObject(data.query).search).map(asObject).filter((item) => item.title).map((item) => ({
      title: plainText(item.title, 200), snippet: plainText(decodeEntities(String(item.snippet ?? "")), 400),
      url: publicWebUrl(`https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`)
    }));
    return { scope: "Wikipedia only", note: "General web search is not available right now; these results come from Wikipedia only. Say so in the reply.",
      results, provenance: { service: SERVICE_ID, source: "Wikipedia search", url, retrieved_at: nowIso(deps.now) } };
  }

  async function read(args = {}, deps = {}) {
    let url = publicWebUrl(args.url);
    if (!url) throw fail(READ, "invalid_url", "Only public https:// web pages can be opened.");
    if (!deps.knownUrls?.has(url)) {
      throw fail(READ, "url_not_supplied", "Only an address that the researcher wrote or that a lookup in this turn returned can be opened. Search first, or ask for the link.");
    }
    const start = clampInt(args.start, { fallback: 0, min: 0, max: 2_000_000 });
    const fetcher = resolveFetcher(env, deps);
    const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(deps.signal ? [deps.signal] : [])]);
    let page;
    let type;
    try {
      let response;
      for (let hop = 0; ; hop += 1) {
        response = await fetcher(url, { method: "GET", redirect: "manual", signal,
          headers: { Accept: "text/html,text/plain,application/json;q=0.9", "User-Agent": EXTERNAL_USER_AGENT } });
        const location = response.status >= 300 && response.status < 400 ? response.headers.get("Location") : null;
        if (!location) break;
        const next = publicWebUrl(new URL(location, url));
        if (!next || hop >= MAX_REDIRECTS) throw fail(READ, "redirect_refused", "The page redirects to an address that cannot be opened.");
        url = next;
      }
      if (!response.ok) {
        throw fail(READ, "page_unavailable", `The site answered HTTP ${response.status}; the page was not read.`, { status: response.status });
      }
      type = (response.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
      if (type && !/^text\/|json$|xml$/.test(type)) {
        throw fail(READ, "unsupported_page", `This address is a ${safeString(type, 60)} file, not a readable web page.`);
      }
      page = await readCapped(response);
    } catch (error) {
      if (error instanceof ExternalServiceError) throw error;
      throw fail(READ, "page_unavailable", "The page could not be reached.", { retryable: true });
    }
    const html = /html/.test(type) || /^\s*<(?:!doctype|html)/i.test(page.text);
    const { title, text, links } = html ? htmlToText(page.text, url) : { title: "", text: page.text.trim(), links: [] };
    if (!text) throw fail(READ, "no_text", "The page has no readable text; it may need a browser to load.");
    const end = Math.min(start + PART_CHARS, text.length);
    return {
      url, title: title || new URL(url).hostname, text: text.slice(start, end), start, end, total_characters: text.length,
      ...(end < text.length ? { next_start: end } : {}), ...(page.cut ? { page_cut_at_bytes: MAX_PAGE_BYTES } : {}),
      links: links.slice(0, 12),
      provenance: { service: SERVICE_ID, source: new URL(url).hostname, url, retrieved_at: nowIso(deps.now) }
    };
  }

  return {
    id: SERVICE_ID, name: "Web", homepage: null,
    description: "Web search and reading of public pages.",
    availability: () => ({ id: SERVICE_ID, available: !disabled, reason: disabled ? "disabled_by_configuration" : null, authentication_required: false }),
    tools: { [SEARCH]: search, [READ]: read }
  };
}
