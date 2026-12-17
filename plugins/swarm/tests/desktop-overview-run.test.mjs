import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { T, finished, RUNS, runPayload, OPENED, OPENED_URL, isRunUrl, replies, settle, hub, rowNamed, sourceScreen, keys } from "./helpers/overview-hub.mjs";
import { loadPage, listData, serialize } from "./helpers/page-harness.mjs";

// ── the run opened in place ──────────────────────────────────────────────

test("a finished row opens its run beneath the row, and the hash never moves", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  assert.equal(rowNamed(P, "DONE_2").getAttribute("data-href"), "", "a hub row does not navigate");
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.equal(P.location.hash, "#/overview", "expanding a run is not a navigation");
  assert.deepEqual(P.fetchLog.filter(isRunUrl), [OPENED_URL], "the run comes from the run screen's own endpoint");
  const opened = P.findByClass("ovrun");
  assert.equal(opened.length, 1, "the run opens beneath its row");
  const row = rowNamed(P, "DONE_2"), ul = row.parentNode;
  assert.equal(ul.childNodes.indexOf(opened[0]), ul.childNodes.indexOf(row) + 1, "beneath THAT row");
  assert.match(opened[0].textContent, /leaf-a/, "the run's own leaves are drawn");
});

test("a live card opens its run beneath the card too, and the hash never moves", async () => {
  const P = await hub({ run: runPayload("LIVE_A") });
  const card = () => P.findByClass("rcard").find((e) => /LIVE_A/.test(e.textContent));
  assert.equal(card().getAttribute("data-href"), "", "a hub card does not navigate");
  P.tap(card());
  await settle(P, replies({ run: runPayload("LIVE_A") }));
  assert.equal(P.location.hash, "#/overview", "expanding a live run is not a navigation");
  const opened = P.findByClass("ovrun");
  assert.equal(opened.length, 1, "the live run opens beneath its card");
  const parent = card().parentNode;
  assert.equal(parent.childNodes.indexOf(opened[0]), parent.childNodes.indexOf(card()) + 1, "beneath THAT card");
});

test("an open live run re-reads on each hub refresh, so its leaves keep moving", async () => {
  const liveRun = (state) => ({ ...runPayload("LIVE_A"), finishedMs: null,
    tasks: [{ id: "leaf-a", state, model: "glm", tokens: { input: 10, output: 20 }, after: [] }], waves: [["leaf-a"]] });
  const P = await hub({ run: liveRun("running") });
  P.tap(P.findByClass("rcard").find((e) => /LIVE_A/.test(e.textContent)));
  await settle(P, replies({ run: liveRun("running") }));
  assert.match(P.findByClass("ovrun")[0].textContent, /leaf-aglm◐ running/);
  P.fireSse("runs", "{}");
  await settle(P, replies({ run: liveRun("ok") }));
  assert.equal(P.fetchLog.filter(isRunUrl).length, 2, "the live run is read again");
  assert.match(P.findByClass("ovrun")[0].textContent, /leaf-aglm✓ ok/, "and redrawn with its new state");
});

test("a live run whose re-read fails keeps its last drawing open", async () => {
  const liveRun = { ...runPayload("LIVE_A"), finishedMs: null };
  const P = await hub({ run: liveRun });
  P.tap(P.findByClass("rcard").find((e) => /LIVE_A/.test(e.textContent)));
  await settle(P, replies({ run: liveRun }));
  P.fireSse("runs", "{}");
  await settle(P, replies({ run: liveRun }), [/^\/api\/runs\/C--code-listproj\/LIVE_A$/]);
  assert.equal(P.findByClass("ovrun").length, 1, "a blip does not close the open run");
});

test("the hub expands a run with the run screen's own markup", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.equal(P.findByClass("ovrun").length, 1, "the hub draws the opened run at all");
  const opened = P.findByClass("ovrun")[0];
  const R = loadPage({ layout: "desktop", clock: () => T });
  await settle(R);
  await sourceScreen(R, "#/run/" + OPENED);
  assert.deepEqual(opened.childNodes.map(serialize), R.main.childNodes.map(serialize),
    "the expansion is the run screen's own renderer, never a second one");
});

test("a second click closes the row, and opening another closes the first", async () => {
  const P = await hub({ run: runPayload("DONE_3") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.equal(P.findByClass("ovrun").length, 1);
  P.tap(rowNamed(P, "DONE_3"));
  await settle(P, replies({ run: runPayload("DONE_3") }));
  assert.deepEqual(keys(P, "ovrun"), ["ov:C--code-listproj/DONE_3"], "one row open at a time");
  assert.equal(P.location.hash, "#/overview");
  P.tap(rowNamed(P, "DONE_3"));
  await settle(P, replies({ run: runPayload("DONE_3") }));
  assert.equal(P.findByClass("ovrun").length, 0, "a second click on the same row closes it");
  assert.deepEqual(P.fetchLog.filter(isRunUrl), [OPENED_URL, "/api/runs/C--code-listproj/DONE_3"],
    "closing reads nothing");
});

test("the open row survives the hub's own re-render", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  P.fireSse("runs", "{}");
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.equal(P.findByClass("ovrun").length, 1, "the hub's poll re-render keeps the open row");
  assert.deepEqual(P.fetchLog.filter(isRunUrl), [OPENED_URL], "and holds it rather than reading it twice");
});

test("a failed run read closes the row again rather than leaving an empty shelf", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }), [/^\/api\/runs\/C--code-listproj\/DONE_2$/]);
  assert.equal(P.findByClass("ovrun").length, 0);
  assert.equal(P.location.hash, "#/overview");
});

// A project directory may carry `&` (`C:\code\R&D`); the row's key reaches the page
// escaped in the attribute and decoded in the click, and both must name the same run.
test("a finished row whose project carries & opens beneath its row", async () => {
  const amp = { ...finished("AMP", 1), project: "C--code-R&D", group: "C--code-R&D" };
  const runs = { ...RUNS, runs: [amp] };
  const opened = { ...runPayload("AMP"), project: "C--code-R&D" };
  const table = [[(u) => /^\/api\/runs(\?|$)/.test(u), runs], ...replies({ run: opened }).slice(1)];
  const P = loadPage({ layout: "desktop", clock: () => T });
  await settle(P, table);
  const row = P.findByClass("row").find((e) => e.getAttribute("data-hub"));
  // The harness keeps attributes as written; a browser hands dataset the decoded value.
  row.dataset.hub = row.getAttribute("data-hub").replace(/&amp;/g, "&");
  P.tap(row);
  await settle(P, table);
  assert.equal(P.findByClass("ovrun").length, 1, "the & row opens like any other");
});

test("the hub with no runs says so in the Runs screen's own words", async () => {
  const P = loadPage({ layout: "desktop", clock: () => T });
  await settle(P, [[(u) => /^\/api\/runs(\?|$)/.test(u), { ...RUNS, runs: [] }], ...replies().slice(1)]);
  const empty = P.findByClass("empty").map((e) => e.textContent);
  assert.ok(empty.some((t) => /no runs under output\/ yet/.test(t)), "the hub's empty feed: " + JSON.stringify(empty));
});

// The flyout's reads are optional: one that never answers must not hold the feed back.
test("a flyout read that stalls does not hold the run feed back", async () => {
  const P = loadPage({ layout: "desktop", clock: () => T });
  for (let n = 0; n < 4; n++) {
    await P.flush();
    for (const url of P.pendingUrls()) {
      if (url === "/api/usage") continue; // never answers
      const reply = replies().find(([m]) => m(url));
      P.respond((u) => u === url, reply[1]);
    }
  }
  P.fireTimers(1500);
  await P.flush(); await P.flush();
  assert.equal(P.findByClass("rcard").length, 2, "the live cards draw without the stalled read");
});

// The run screen's desktop cut is laid out by rules keyed to main's own children; the
// hub nests that cut inside `.ovrun`, so every such rule must also reach it there.
test("every run-screen desktop rule also reaches the run opened on the hub", () => {
  const css = readFileSync(new URL("../src/serve/desktop.css", import.meta.url), "utf8");
  const bare = css.split("\n").filter((l) => l.includes("main:has(> .banner):has(> .graph)") && !l.includes(":is(main:has(> .banner):has(> .graph), .ovrun)"));
  assert.deepEqual(bare.map((l) => l.trim().slice(0, 80)).filter((l) => !l.startsWith("main:has(> .banner):has(> .graph) {")), [], "run-screen rules the hub's .ovrun cannot reach");
  assert.match(css, /\.ovrun\)?\s*>\s*\.actionbar[^{]*\{[^}]*position:\s*static/, "the report bar sits in the opened run, never fixed over the hub");
});

// A leaf reached from the run the hub opened replaces that run under its row: the hub
// never navigates away from its sidebar, and the leaf's way back to the tree returns.
test("a leaf opened from the hub's run takes the run's place, and Show in tree returns", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  const leafRow = P.findByClass("row").find((e) => e.getAttribute("data-href").endsWith("/leaf/leaf-a"));
  P.tap(leafRow);
  await settle(P, replies({ run: runPayload("DONE_2") }), [/\/leaves\//]);
  assert.equal(P.location.hash, "#/overview", "opening the leaf is not a navigation");
  assert.equal(P.findByClass("ovleaf").length, 1, "the leaf opens beneath the row");
  assert.equal(P.findByClass("ovrun").length, 0, "in the run's place");
  assert.equal(P.findByClass("ovpanel").length, 1, "and the sidebar stays");
  assert.ok(P.fetchLog.includes(OPENED_URL + "/leaves/leaf-a"), "from the leaf screen's own endpoint");
  P.tap(P.findByClass("show")[0]);
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.equal(P.findByClass("ovrun").length, 1, "Show in tree returns to the run");
  assert.equal(P.findByClass("ovleaf").length, 0);
  assert.equal(P.location.hash, "#/overview");
});

// The toggle heads the sidebar's column, not the feed: shut, the feed must not hold it.
test("the flyout toggle is main's, beside the feed, open or shut", async () => {
  const P = await hub();
  const bar = () => P.findByClass("ovbar")[0];
  assert.equal(bar().parentNode, P.main, "open: the toggle heads the sidebar column");
  P.tap(P.findByClass("ovtoggle")[0]);
  await settle(P);
  assert.equal(bar().parentNode, P.main, "shut: still main's, never inside the feed");
});

test("the leaf screen and the hub's leaf fill main, uncapped", () => {
  const css = readFileSync(new URL("../src/serve/desktop.css", import.meta.url), "utf8");
  const leaf = css.split("\n").filter((l) => l.includes(".chips.hero") || l.includes(".ovleaf"));
  assert.ok(leaf.length > 0);
  assert.deepEqual(leaf.filter((l) => /max-width\s*:\s*1100px/.test(l)), [], "no leaf rule caps it at the reading width");
});

// The hub holds the opened leaf's payload, not its markup: a disclosure toggled inside it
// re-renders from ui state like the leaf screen does, rather than repainting a stale copy.
test("the hub's leaf opens and closes its output like the leaf screen", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  P.tap(P.findByClass("row").find((e) => e.getAttribute("data-href").endsWith("/leaf/leaf-a")));
  await settle(P, replies({ run: runPayload("DONE_2") }), [/\/leaves\//]);
  const disc = () => P.findByClass("disc").find((e) => e.hasAttribute("data-output"));
  assert.equal(P.findByClass("dbody").length, 0);
  P.tap(disc());
  await settle(P);
  assert.equal(P.findByClass("dbody").length, 1, "the output opens in the hub's leaf");
  P.tap(disc());
  await settle(P);
  assert.equal(P.findByClass("dbody").length, 0, "and closes again");
});

// The feed spans both of main's rows; row 1 must stay the tab's own height, or a run
// opened in the feed shares its height into it and pushes the panel down the page.
test("the flyout's tab row does not grow with the feed", () => {
  const css = readFileSync(new URL("../src/serve/desktop.css", import.meta.url), "utf8");
  assert.match(css, /main:has\(> \.ovfeed\) \{ grid-template-rows:auto 1fr; \}/);
});

// A same-name pair under both results roots is two rows. The 409 belongs under the row
// that was tapped: one panel, one toggle, and the other row stays closed.
test("a same-name pair opens its conflict panel under the row that was tapped, once", async () => {
  const dup = (rootLabel) => ({ ...finished("DUP", 1), rootLabel });
  const runs = { ...listData(dup("output")), runs: [dup("output"), dup("runs")] };
  const table = [[(u) => /^\/api\/runs(\?|$)/.test(u), runs], ...replies().slice(1)];
  const P = loadPage({ layout: "desktop", clock: () => T });
  await settle(P, table);
  const hubs = () => P.findByClass("row").map((e) => e.getAttribute("data-hub")).filter(Boolean);
  assert.deepEqual(hubs(), ["output/C--code-listproj/DUP", "runs/C--code-listproj/DUP"],
    "each row carries its own root, so the pair is two toggles, not one");

  P.tap(P.findByClass("row").find((e) => e.getAttribute("data-hub") === "runs/C--code-listproj/DUP"));
  // The rebuild refetches the feed first; the run detail is asked for once that lands.
  for (let n = 0; n < 6 && !P.pendingUrls().includes("/api/runs/C--code-listproj/DUP"); n++) {
    await P.flush();
    for (const url of P.pendingUrls()) {
      if (url === "/api/runs/C--code-listproj/DUP") continue;
      const reply = table.find(([m]) => m(url));
      assert.ok(reply, "unexpected request: " + url);
      P.respond((u) => u === url, reply[1]);
    }
  }
  P.fail((u) => u === "/api/runs/C--code-listproj/DUP", 409, {
    conflict: ["/home/output/C--code-listproj/DUP", "/home/runs/C--code-listproj/DUP"], remedy: "reconcile the duplicate",
  });
  for (let n = 0; n < 4; n++) await P.flush();

  const opened = P.findByClass("ovrun");
  assert.equal(P.findByClass("conflict").length, 1, "the 409 panel is drawn once");
  assert.equal(opened.length, 1, "only the tapped row opens");
  assert.equal(opened[0].getAttribute("data-key"), "ov:runs/C--code-listproj/DUP", "under the runs/ row");
  const row = P.findByClass("row").find((e) => e.getAttribute("data-hub") === "runs/C--code-listproj/DUP");
  assert.equal(row.parentNode.childNodes.indexOf(opened[0]), row.parentNode.childNodes.indexOf(row) + 1, "beneath THAT row");
  assert.ok(P.fetchLog.includes("/api/runs/C--code-listproj/DUP"), "the detail route still keys on project/name");
});

test("a wave label in the hub's opened run folds its wave", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  const wave = () => P.findByClass("wave-label")[0];
  const before = P.findByClass("ovrun")[0].textContent;
  P.tap(wave());
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.notEqual(P.findByClass("ovrun")[0].textContent, before, "the tap folds the wave in place");
  assert.equal(P.location.hash, "#/overview");
});

// Operator 2026-09-28: "'show in tree' already does that, it likely just needs to be
// reworded or moved for desktop". The way back heads the leaf as a chip; the card's link is the phone's.
test("the leaf's way back to the waves is a chip at its head on desktop", async () => {
  const P = await hub({ run: runPayload("DONE_2") });
  P.tap(rowNamed(P, "DONE_2"));
  await settle(P, replies({ run: runPayload("DONE_2") }));
  P.tap(P.findByClass("row").find((e) => e.getAttribute("data-href").endsWith("/leaf/leaf-a")));
  await settle(P, replies({ run: runPayload("DONE_2") }), [/\/leaves\//]);
  const back = P.findByClass("back")[0];
  assert.ok(back && back.parentNode.classList.contains("hero"), "the chip sits in the leaf's hero chips");
  assert.match(back.textContent, /waves/);
  P.tap(back);
  await settle(P, replies({ run: runPayload("DONE_2") }));
  assert.equal(P.findByClass("ovrun").length, 1, "it returns to the run's waves");
  const css = readFileSync(new URL("../src/serve/desktop.css", import.meta.url), "utf8");
  assert.match(css, /\.vchip\.back \{ display:inline-block;/, "desktop shows the chip");
  assert.match(css, /\.card \.cf \.show \{ display:none; \}/, "and drops the card's link it replaces");
});
