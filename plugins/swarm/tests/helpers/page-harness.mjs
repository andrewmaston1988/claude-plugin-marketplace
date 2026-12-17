// The vm harness page.html's tests drive: a mini-DOM, a global fetch the test
// resolves by hand, and the fixtures every page test starts from. Split out of
// page-route.test.mjs, which was already 743 lines before this change and would
// only have grown — the tests and the machinery that boots the page are separate
// concerns, and the machinery is the half that no test row reads.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { logosScript } from "../../src/serve/logos.mjs";
import { PAGE, pageHtml } from "../../src/serve/page-assets.mjs";

// page.html is one IIFE inside a <script> tag with no exports: route(), the
// renderers, the paint primitives and `api` are all closed over. So this
// harness does not stub `api()` (it is unreachable from outside) — it stubs
// the GLOBAL fetch that api() calls, captures the listeners the page registers
// (hashchange/resize on window, run/runs on the EventSource), and runs a
// mini-DOM underneath setHtml/morph so a test observes the same tree a phone
// would. Every fetch resolves by hand, because the defect is a race: only a
// harness that controls resolution order can reproduce it.

export { PAGE };
const LIVE_JS = readFileSync(fileURLToPath(new URL("../../src/serve/live.js", import.meta.url)), "utf8");
const PERF_JS = readFileSync(fileURLToPath(new URL("../../src/serve/perf.js", import.meta.url)), "utf8");
const DESKTOP_JS = readFileSync(fileURLToPath(new URL("../../src/serve/desktop.js", import.meta.url)), "utf8");
const LOGOS_JS = logosScript();

// ── mini-DOM ─────────────────────────────────────────────────────────────
// Just enough of a DOM for page.html to boot and paint for real: setHtml
// parses markup into a node tree and morph() walks it. Supports exactly the
// tags and attributes page.html's templates produce — not a general engine.

function makeText(v) {
  const t = { nodeType: 3, nodeValue: String(v), get textContent() { return this.nodeValue; } };
  t.cloneNode = () => makeText(t.nodeValue);
  return t;
}

function makeElement(tag, ids) {
  const el = {
    nodeType: 1, tagName: tag.toUpperCase(), attributes: [], childNodes: [], parentNode: null, listeners: {},
    style: { setProperty() {} }, dataset: {},
  };
  Object.defineProperty(el, "parentElement", { get: () => el.parentNode });
  Object.defineProperty(el, "children", { get: () => el.childNodes.filter((n) => n.nodeType === 1) });
  Object.defineProperty(el, "textContent", {
    get: () => el.childNodes.map((n) => n.textContent).join(""),
    set: (v) => { el.childNodes = [makeText(v)]; },
  });
  el.contains = (n) => { for (let p = n; p; p = p.parentNode) if (p === el) return true; return false; };
  el.hasAttribute = (n) => el.attributes.some((a) => a.name === n);
  el.getAttribute = (n) => { const a = el.attributes.find((x) => x.name === n); return a ? a.value : ""; };
  el.setAttribute = (n, v) => {
    const a = el.attributes.find((x) => x.name === n);
    if (a) a.value = String(v); else el.attributes.push({ name: n, value: String(v) });
    if (n === "id") ids.set(String(v), el);
    // The delegated click listener reads t.dataset.*, so data-* attributes must land there.
    if (n.startsWith("data-")) el.dataset[n.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  };
  el.removeAttribute = (n) => { el.attributes = el.attributes.filter((a) => a.name !== n); };
  Object.defineProperty(el, "className", { get: () => el.getAttribute("class"), set: (v) => el.setAttribute("class", v) });
  const read = () => new Set(el.getAttribute("class").split(/\s+/).filter(Boolean));
  const write = (cs) => el.setAttribute("class", [...new Set(cs)].join(" "));
  el.classList = {
    add: (...cs) => write([...read(), ...cs]),
    remove: (...cs) => write([...read()].filter((c) => !cs.includes(c))),
    toggle: (n, force) => { const want = force === undefined ? !read().has(n) : force; write([...read()].filter((c) => c !== n)); if (want) write([...read(), n]); return want; },
    contains: (n) => read().has(n),
  };
  el.getBoundingClientRect = () => ({ top: 0, left: 0, width: 0, height: 0 });
  el.addEventListener = (t, f) => { (el.listeners[t] ||= []).push(f); };
  // Like the DOM, inserting an attached node MOVES it — morph() relies on that to reorder children.
  const detach = (n) => { const p = n.parentNode; if (p) { const j = p.childNodes.indexOf(n); if (j >= 0) p.childNodes.splice(j, 1); } };
  el.appendChild = (c) => { detach(c); c.parentNode = el; el.childNodes.push(c); return c; };
  el.insertBefore = (n, ref) => {
    detach(n);
    n.parentNode = el;
    const i = ref ? el.childNodes.indexOf(ref) : -1;
    if (i < 0) el.childNodes.push(n); else el.childNodes.splice(i, 0, n);
    return n;
  };
  el.removeChild = (c) => { const i = el.childNodes.indexOf(c); if (i >= 0) el.childNodes.splice(i, 1); c.parentNode = null; return c; };
  el.cloneNode = (deep) => {
    const c = makeElement(el.tagName, ids);
    for (const a of el.attributes) c.setAttribute(a.name, a.value);
    if (deep) for (const n of el.childNodes) {
      const k = n.nodeType === 1 ? n.cloneNode(true) : makeText(n.nodeValue);
      c.appendChild(k);
    }
    return c;
  };
  if (tag === "template") {
    // A template's markup parses into .content, NOT childNodes — morph reads
    // tpl.content; a template never has children of its own.
    let content = null;
    // rawHtml keeps the string the page built: parsing decodes `&amp;lt;` to `&lt;`,
    // so a double-escape is invisible in the tree and visible only here.
    Object.defineProperty(el, "innerHTML", { get: () => "", set: (v) => { el.rawHtml = String(v); content = parseHtml(String(v), ids); } });
    Object.defineProperty(el, "content", { get: () => content });
  } else {
    Object.defineProperty(el, "innerHTML", {
      get: () => el.textContent,
      set: (v) => { const f = parseHtml(String(v), ids); el.childNodes = [...f.childNodes]; for (const c of el.childNodes) c.parentNode = el; },
    });
  }
  return el;
}

function makeFragment() {
  return { nodeType: 11, childNodes: [], parentNode: null, get textContent() { return this.childNodes.map((n) => n.textContent).join(""); } };
}

// HTML voids never take children, whether or not the markup self-closes them.
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function parseHtml(markup, ids) {
  const frag = makeFragment();
  const stack = [frag];
  let i = 0;
  const pushText = (t) => { if (t) stack[stack.length - 1].childNodes.push(makeText(t)); };
  while (i < markup.length) {
    const lt = markup.indexOf("<", i);
    if (lt < 0) { pushText(markup.slice(i)); break; }
    if (lt > i) pushText(markup.slice(i, lt));
    if (markup.startsWith("<!--", lt)) { const e = markup.indexOf("-->", lt); i = e < 0 ? markup.length : e + 3; continue; }
    const gt = markup.indexOf(">", lt);
    const raw = markup.slice(lt + 1, gt);
    i = gt + 1;
    if (raw.startsWith("/")) { if (stack.length > 1) stack.pop(); continue; }
    const self = raw.endsWith("/");
    const inner = self ? raw.slice(0, -1) : raw;
    const m = inner.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (!m) continue; // stray "<" — page.html escapes these out of text, so none
    const el = makeElement(m[1], ids);
    for (const a of inner.slice(m[0].length).matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)="([^"]*)"/g)) el.setAttribute(a[1], a[2]);
    const parent = stack[stack.length - 1];
    parent.childNodes.push(el);
    el.parentNode = parent;
    if (!self && !VOID_TAGS.has(m[1].toLowerCase())) stack.push(el);
  }
  return frag;
}

// ── the page under test ──────────────────────────────────────────────────
export function loadPage(opts = {}) {
  const html = pageHtml();
  // Every inline <script> of the served page, in order; <script src> tags load through head.appendChild.
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

  const ids = new Map();
  const hdr = makeElement("header", ids); hdr.setAttribute("id", "hdr");
  const main = makeElement("main", ids); main.setAttribute("id", "main");
  // The nav is booted from the served markup, not stubbed: the desktop sidebar re-styles
  // this element and the Overview link and the run count live inside it, so an empty
  // element would let a desktop test assert nothing.
  const navMarkup = html.match(/<nav id="nav"[^]*?<\/nav>/);
  const nav = navMarkup ? parseHtml(navMarkup[0], ids).childNodes.find((n) => n.nodeType === 1) : makeElement("nav", ids);
  const navLink = (href) => {
    let found = null;
    (function walk(n) {
      if (found || n.nodeType !== 1) return;
      if (n.tagName === "A" && n.getAttribute("href") === href) { found = n; return; }
      for (const c of n.childNodes) walk(c);
    })(nav);
    return found;
  };
  // The compound nav selector: a pre-resolved stub, since querySelector here only resolves ids.
  const chrome = { "#nav a[href='#/perf']": navLink("#/perf") || makeElement("a", ids) };

  const location = {
    hash: "", search: opts.search || "", origin: "http://localhost",
    // Decision 3's redirects replace the entry; only the fragment matters here.
    replace(u) { const s = String(u), i = s.indexOf("#"); location.hash = i < 0 ? "" : s.slice(i); },
  };
  const winListeners = {};
  const scrolls = [];
  // Decision 1's single source: --layout is what desktop.css sets and isDesktop() reads,
  // so the stub answers exactly that property and nothing else. A function lets a test
  // narrow the window mid-session and drive the resize listener.
  const layoutNow = typeof opts.layout === "function" ? opts.layout : () => opts.layout;
  const getComputedStyle = () => ({ getPropertyValue: (name) => (name === "--layout" && layoutNow() === "desktop" ? " desktop" : "") });
  const documentElement = makeElement("html", ids);
  const window = { addEventListener: (t, f) => { (winListeners[t] ||= []).push(f); }, scrollTo: (x, y) => scrolls.push([x, y]), getComputedStyle };
  let esListeners = {};
  const esInstances = [];
  let esClosed = 0;
  const fetchLog = [];
  const pendingFetches = [];
  const templates = [];
  // The haptic is the only celebration instrument that can COUNT: two celebrations
  // of the same run write the same document.title, so the title cannot tell one
  // fire from two. navigator.vibrate has no test surface on a real phone (the
  // manual row covers that); here it is a stub, which is exactly what makes
  // "exactly once" checkable.
  const vibrateCalls = [];
  const fetch = (url, init = {}) => {
    fetchLog.push(url);
    return new Promise((resolve, reject) => {
      pendingFetches.push({ url, resolve });
      init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  };
  const timers = [];

  const context = {}; // closed over by the document stub below
  const docListeners = {};
  const document = {
    title: "swarm",
    visibilityState: opts.hidden ? "hidden" : "visible",
    addEventListener: (t, f) => { (docListeners[t] ||= []).push(f); },
    documentElement,
    querySelector: (sel) => (sel.startsWith("#") && !sel.includes(" ") && ids.has(sel.slice(1))) ? ids.get(sel.slice(1)) : (chrome[sel] || makeElement("div", ids)),
    createElement: (tag) => { const el = makeElement(tag, ids); if (tag === "template") templates.push(el); return el; },
    // live.js, logos.js and perf.js really run in this context: the page needs
    // window.swarmLive, window.swarmLogos and window.perfViews. A test that hands in
    // perfViews owns that contract, so the real perf script stays out of its way.
    head: { appendChild: (s) => {
      // A /perf.js that never arrives is a load page.html is built to survive (loadPerfJs
      // swallows the rejection), so a test needs a way to produce one: a script tag that
      // errors, which leaves window.perfViews undefined.
      if (opts.failPerfJs && /perf\.js(\?|$)/.test(s.src)) { s.onerror && s.onerror(); return; }
      if (/live\.js(\?|$)/.test(s.src)) vm.runInContext(LIVE_JS, context, { filename: "live.js" });
      else if (/logos\.js(\?|$)/.test(s.src)) vm.runInContext(LOGOS_JS, context, { filename: "logos.js" });
      else if (/perf\.js(\?|$)/.test(s.src) && !opts.perfViews) vm.runInContext(PERF_JS, context, { filename: "perf.js" });
      else if (/desktop\.js(\?|$)/.test(s.src)) vm.runInContext(DESKTOP_JS, context, { filename: "desktop.js" });
      s.onload && s.onload();
    } },
  };
  const DOMParser = function () { this.parseFromString = (markup) => ({ documentElement: parseHtml(markup, ids).childNodes[0] }); };
  // readyState/close()/onopen: enough of the real EventSource surface for D6's
  // reconnect wiring — a fresh instance per connect() call, CONNECTING until a
  // test drives it to OPEN or CLOSED, since nothing here simulates a real socket.
  const EventSource = function () {
    const es = { readyState: EventSource.CONNECTING, addEventListener: (t, f) => { (esListeners[t] ||= []).push(f); }, close: () => { es.readyState = EventSource.CLOSED; esClosed++; } };
    esInstances.push(es);
    return es;
  };
  EventSource.CONNECTING = 0; EventSource.OPEN = 1; EventSource.CLOSED = 2;

  Object.assign(context, { window, document, location, fetch, DOMParser, EventSource, getComputedStyle,
    navigator: { vibrate: (p) => { vibrateCalls.push(p); return true; } },
    URLSearchParams, AbortController,
    // Intervals are captured like the timeouts — the page must not depend on
    // wall-clock time either way — but they REPEAT, so fireTimers does not null
    // one out after its first fire.
    setInterval: (fn, ms) => { timers.push({ fn, ms, every: true }); return timers.length; },
    // Timers are captured, never fired, unless a test fires them: the page must not
    // depend on wall-clock time to behave.
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
    queueMicrotask: (f) => Promise.resolve().then(f), console });
  if (opts.perfViews) window.perfViews = opts.perfViews; // an explicit stub replaces what perf.js installs
  // Absent unless a test hands one in — the page must render without storage.
  if (opts.storage) context.localStorage = opts.storage;
  // Date.now under the test's control, for cadence tests; `new Date()` stays real.
  if (opts.clock) context.Date = class extends Date { static now() { return opts.clock(); } };
  vm.createContext(context);
  if (opts.logos) vm.runInContext(LOGOS_JS, context, { filename: "logos.js" });
  for (const script of scripts) vm.runInContext(script, context, { filename: "page.html" });

  // One macrotask turn drains every microtask chain (loadScript boot, fetch
  // then-chains, the coalescing latch) — exactly one flush per settled step.
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const respond = (pred, data) => {
    const i = pendingFetches.findIndex((f) => pred(f.url));
    assert.ok(i >= 0, `no pending fetch for the expected request (log: ${fetchLog.join(", ")})`);
    const f = pendingFetches.splice(i, 1)[0];
    f.resolve({ ok: true, status: 200, json: async () => data });
  };
  const isList = (u) => /^\/api\/runs(\?|$)/.test(u);
  const isRun = (u) => /^\/api\/runs\/[^/]+\/[^/?]+(\?|$)/.test(u);
  const isPerf = (u) => u.startsWith("/api/perf");
  const isCost = (u) => u.startsWith("/api/cost");
  const isLeaf = (u) => /^\/api\/runs\/[^/]+\/[^/]+\/leaves\//.test(u);

  return {
    location, hdr, main, nav, perfTab: chrome["#nav a[href='#/perf']"], flush, scrolls,
    // A tap on one delegated target: page.html's click listener resolves e.target.closest(),
    // so the caller names the element the tap lands on rather than the listener walking up.
    // closest() honours the page's own `[data-x], …` selector, so a target it does not list is not tapped.
    tap: (el) => main.listeners.click.forEach((f) => f({ target: { closest: (sel) => {
      const attrs = [...sel.matchAll(/\[([\w-]+)\]/g)].map((m) => m[1]);
      for (let n = el; n && n.nodeType === 1; n = n.parentNode) if (attrs.some((a) => n.hasAttribute(a))) return n;
      return null;
    } } })),
    fireHashchange: () => winListeners.hashchange.forEach((f) => f()),
    // Decision 3's other half: the redirect fires on resize too, not only on route.
    fireResize: () => (winListeners.resize || []).forEach((f) => f()),
    fireSse: (t, d) => (esListeners[t] || []).forEach((f) => f({ data: d || "{}" })),
    esCount: () => esInstances.length,
    esClosedCount: () => esClosed,
    // Timeouts still armed (not fired, not cleared): a pending reconnect backoff shows here.
    armedTimeouts: () => timers.filter((t) => t.fn && !t.every).length,
    fireVisibility: (state) => { document.visibilityState = state; (docListeners.visibilitychange || []).forEach((f) => f()); },
    // Drives the CURRENT (latest) EventSource — the one page.html's connect() just
    // created — since a reconnect replaces `es` with a fresh instance.
    fireEsOpen: () => { const es = esInstances[esInstances.length - 1]; es.readyState = EventSource.OPEN; es.onopen && es.onopen(); },
    fireEsError: (readyState) => { const es = esInstances[esInstances.length - 1]; if (readyState !== undefined) es.readyState = readyState; es.onerror && es.onerror(); },
    fetchLog,
    pendingCount: () => pendingFetches.length,
    pendingUrls: () => pendingFetches.map((f) => f.url),
    fireTimers: (ms) => timers.filter((t) => t.fn && t.ms === ms).forEach((t) => { const fn = t.fn; if (!t.every) t.fn = null; fn(); }),
    listFetches: () => fetchLog.filter(isList),
    runFetches: () => fetchLog.filter(isRun),
    respondList: (data) => respond(isList, data),
    respondRun: (data) => respond(isRun, data),
    respondPerf: (data) => respond(isPerf, data),
    respondCost: (data) => respond(isCost, data),
    costFetches: () => fetchLog.filter(isCost),
    respondLeaf: (data) => respond(isLeaf, data),
    respond: (pred, data) => respond(pred, data),
    fail: (pred, status = 500, body = { error: "down" }) => { const i = pendingFetches.findIndex((f) => pred(f.url)); assert.ok(i >= 0, "no pending fetch to fail"); pendingFetches.splice(i, 1)[0].resolve({ ok: false, status, json: async () => body }); },
    isPerf,
    mainText: () => main.textContent,
    // Every painted element carrying `cls`, in document order. The mini-DOM's
    // querySelector only resolves ids, and textContent cannot distinguish an
    // element that rendered from one that rendered in the wrong container.
    findByClass: (cls, root = main) => {
      const out = [];
      (function walk(n) {
        if (n.nodeType !== 1) return;
        if (n.getAttribute("class").split(/\s+/).includes(cls)) out.push(n);
        for (const c of n.childNodes) walk(c);
      })(root);
      return out;
    },
    // The screen the user sees is header + main together — the flicker wipes both.
    screenText: () => `${hdr.textContent}\n${main.textContent}`,
    // Every setHtml payload in paint order, as built — the only view of escaping.
    rawHtml: () => templates.map((t) => t.rawHtml || "").join("\n"),
    docTitle: () => document.title,
    vibrations: () => vibrateCalls,
    seam: () => window.__swarmPage,
    snapshot: () => window.__swarmPage && window.__swarmPage.snapshot(),
  };
}

// The mini-DOM's innerHTML getter returns text, so markup snapshots serialise the tree.
export function serialize(n) {
  if (n.nodeType === 3) return n.nodeValue;
  const kids = n.childNodes.map(serialize).join("");
  if (n.nodeType !== 1) return kids;
  const tag = n.tagName.toLowerCase();
  return `<${tag}${n.attributes.map((a) => ` ${a.name}="${a.value}"`).join("")}>${kids}</${tag}>`;
}

// ── fixtures ─────────────────────────────────────────────────────────────
export const RUN_URL = "#/run/C--code-tgt/TARGETRUN";
export const targetRun = () => ({
  project: "C--code-tgt", name: "TARGETRUN", groupLabel: "tgt", startedMs: Date.now() - 60_000,
  finishedMs: null, abortedMs: null, stoppedMs: null, quietWarnMs: 60_000, totals: { byState: { ok: 1 } },
  tasks: [{ id: "leaf-a", state: "ok", model: "glm", tokens: { input: 10, output: 20 }, after: [] }],
  waves: [["leaf-a"]],
});
export const listRow = (over = {}) => ({
  project: "C--code-listproj", group: "C--code-listproj", name: "LISTRUN", groupLabel: "list-label",
  active: true, startedMs: Date.now() - 1000, mtimeMs: Date.now(), finishedMs: null,
  byState: { running: 1 }, leaves: 1, waves: 1, tokens: 100, ...over,
});
export const listData = (row) => ({ clockMs: 1000, uiPollMs: 5000, grading: true, finishedTotals: {}, runs: [row] });
