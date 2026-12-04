// Tests for Zen PR Tabs, run in a throwaway Zen by tools/test.sh (chrome
// context, through Marionette). tools/test.sh defines FAKE_GH, FAKE_GH_LOG
// and ONLY above this file.
//
// GitHub is a stub that answers from FIXTURES: tabs point at PRs of the
// made-up owner "zpr-test", whose pages are GitHub's 404 page.

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) {
      return value;
    }
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await wait(50);
  }
}
function assert(cond, message) {
  if (!cond) {
    throw new Error(message);
  }
}
function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${message}: expected ${e}, got ${a}`);
}

// ------------------------------------------------------------ GitHub stub

const check = (name, conclusion, status = "COMPLETED") => ({
  __typename: "CheckRun",
  name,
  status,
  conclusion,
  detailsUrl: `https://ci.invalid/${encodeURIComponent(name)}`,
});
/** A commit status, as Vercel posts them. */
const commitStatus = (context, state, url = `https://vercel.invalid/${encodeURIComponent(context)}`) => ({
  __typename: "StatusContext",
  context,
  state,
  targetUrl: url,
});
const deployment = (environment, state, createdAt = new Date().toISOString()) => ({
  environment,
  createdAt,
  latestStatus: { state, logUrl: `https://vercel.invalid/logs/${encodeURIComponent(environment)}` },
});
function statusNode({
  state = "OPEN",
  draft = false,
  rollup = null,
  checks = [],
  mergedAt = null,
  deploy = [],
  merge = "CLEAN",
  review = null,
  deployments = [],
} = {}) {
  return {
    state,
    isDraft: draft,
    mergedAt,
    mergeStateStatus: merge,
    reviewDecision: review,
    baseRefName: "uat",
    commits: { nodes: [{ commit: { statusCheckRollup: rollup && { state: rollup, contexts: { nodes: checks } } } }] },
    mergeCommit: mergedAt
      ? { oid: "merge", statusCheckRollup: { state: "SUCCESS", contexts: { nodes: deploy } }, deployments: { nodes: deployments } }
      : null,
  };
}
function details({ previews = [], failing = [], sentry = [] } = {}) {
  return {
    body: sentry.map(id => `See https://acme.sentry.io/issues/${id}/`).join("\n"),
    comments: { nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: { state: "FAILURE", contexts: { nodes: failing.map(n => check(n, "FAILURE")) } },
            deployments: {
              nodes: previews.map((url, i) => ({
                environment: `Preview – app${i}`,
                createdAt: "2026-01-01T00:00:00Z",
                latestStatus: { state: "SUCCESS", environmentUrl: url },
              })),
            },
          },
        },
      ],
    },
  };
}

const FIXTURES = {}; // PR number -> { status, details }
let LATER = []; // the default branch's commits after a merge, newest first
const github = { calls: 0, detailCalls: 0, fail: null, hang: false };

function stubFetch(win) {
  if (win.__zprRealFetch) {
    return;
  }
  win.__zprRealFetch = win.fetch;
  win.fetch = async (url, options = {}) => {
    if (!String(url).startsWith("https://api.github.com/")) {
      return win.__zprRealFetch(url, options);
    }
    const { query } = JSON.parse(options.body);
    const isDetails = query.includes("comments(last");
    github.calls++;
    github.detailCalls += isDetails ? 1 : 0;
    if (github.hang) {
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason)));
    }
    const failure = typeof github.fail === "function" ? github.fail(query) : github.fail;
    if (failure) {
      return new win.Response(JSON.stringify({ message: failure.message ?? "stub failure" }), {
        status: failure.status ?? 502,
        headers: failure.headers ?? {},
      });
    }
    if (query.includes("defaultBranchRef")) {
      const later = { repository: { defaultBranchRef: { target: { history: { nodes: LATER } } } } };
      return new win.Response(JSON.stringify({ data: later }), { status: 200 });
    }
    const data = {};
    for (const [, alias, number] of query.matchAll(/(p\d+): repository\([^)]*\) \{ pullRequest\(number: (\d+)\)/g)) {
      const fixture = FIXTURES[number];
      data[alias] = fixture ? { pullRequest: isDetails ? fixture.details ?? details() : fixture.status } : null;
    }
    return new win.Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

// --------------------------------------------------------------- helpers

const windows = () => [...Services.wm.getEnumerator("navigator:browser")].filter(w => !w.closed);
const url = n => `https://github.com/zpr-test/repo/pull/${n}`;
const keyOf = n => `zpr-test/repo#${n}`;
const tabsFor = (win, n) => win.gBrowser.tabs.filter(t => t.getAttribute("zpr-key") === keyOf(n));
const treeOf = (win, n) => win.gBrowser.tabs.filter(t => t.getAttribute("zpr-owner") === keyOf(n));
let next = 1000;
/** A fresh PR number with the given status (and details) fixture. */
function pr(statusFields, detailFields) {
  const n = next++;
  FIXTURES[n] = { status: statusNode(statusFields), details: detailFields && details(detailFields) };
  return n;
}
function open(n, { win = window, select = false } = {}) {
  const tab = win.gBrowser.addTrustedTab(url(n), { inBackground: !select });
  if (select) {
    win.gBrowser.selectedTab = tab;
  }
  return tab;
}
const badged = (tab, state) => tab.getAttribute("zpr-state") === state;

/** Closes every tab but a blank one and restarts the add-on in every window, with nothing cached. */
async function reset() {
  for (const win of windows()) {
    if (win !== window) {
      win.close();
    }
  }
  const blank = gBrowser.addTrustedTab("about:blank");
  gBrowser.selectedTab = blank;
  gBrowser.removeTabs(gBrowser.tabs.filter(t => t !== blank), { animate: false });
  await wait(100);
  Object.assign(github, { calls: 0, detailCalls: 0, fail: null, hang: false });
  LATER = [];
  await IOUtils.remove(FAKE_GH_LOG, { ignoreAbsent: true });
  for (const win of windows()) {
    restartApp(win);
  }
  await until(() => windows().every(w => w.gZenPrTabs?.cached), "the add-on to start");
}
function restartApp(win) {
  const src = new URL(win.gZenPrTabs?.scriptURL ?? "chrome://zenprtabs/content/pr-tabs.uc.js");
  win.gZenPrTabs?.stop();
  src.search = `?test-${Date.now()}`;
  Services.scriptloader.loadSubScript(src.href, win);
}
async function openWindow() {
  const win = OpenBrowserWindow();
  await new Promise(r => win.addEventListener("load", r, { once: true }));
  await win.delayedStartupPromise;
  stubFetch(win);
  await until(() => win.gZenPrTabs?.cached, "the add-on in the new window", 10000);
  await wait(300);
  return win;
}
async function ghCalls() {
  return (await IOUtils.readUTF8(FAKE_GH_LOG).catch(() => "")).split("\n").filter(Boolean).length;
}
function undoClose(win = window) {
  if (win.SessionWindowUI?.undoCloseTab) {
    return win.SessionWindowUI.undoCloseTab(win);
  }
  return win.undoCloseTab();
}

// ----------------------------------------------------------------- tests

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test("badge: state and checks", async () => {
  const cases = [
    [pr({ rollup: "SUCCESS", checks: [check("build", "SUCCESS")] }), "open", "success"],
    [pr({ rollup: "FAILURE", checks: [check("lint", "FAILURE")] }), "open", "failure"],
    [pr({ draft: true, rollup: "PENDING", checks: [check("build", null, "IN_PROGRESS")] }), "draft", "pending"],
    [pr({ rollup: "SUCCESS", merge: "BEHIND", review: "REVIEW_REQUIRED" }), "open", "blocked"],
    [pr({ rollup: "SUCCESS", merge: "BLOCKED", review: "CHANGES_REQUESTED" }), "open", "blocked"],
    [pr({ merge: "BLOCKED", review: "REVIEW_REQUIRED" }), "open", "waiting"],
    [pr({ rollup: "SUCCESS", merge: "DIRTY" }), "open", "failure"],
    [pr({ rollup: "PENDING", checks: [check("build", null, "IN_PROGRESS")], merge: "BLOCKED", review: "REVIEW_REQUIRED" }), "open", "pending"],
    [pr({ draft: true, rollup: "SUCCESS", merge: "DRAFT", review: "REVIEW_REQUIRED" }), "draft", "success"],
    [pr({ state: "CLOSED" }), "closed", null],
    [pr({ state: "MERGED", mergedAt: new Date().toISOString(), deploy: [check("Vercel – web", null, "IN_PROGRESS")] }), "merged", "pending"],
    [pr({ state: "MERGED", mergedAt: new Date().toISOString(), deploy: [check("Vercel – web", "SUCCESS")] }), "merged", "success"],
  ];
  const tabs = cases.map(([n]) => open(n));
  await until(() => tabs.every(t => t.hasAttribute("zpr-state") && !t.hasAttribute("busy")), "badges, pages loaded");
  for (const [i, [n, state, ci]] of cases.entries()) {
    eq([tabs[i].getAttribute("zpr-state"), tabs[i].getAttribute("zpr-ci")], [state, ci], `PR ${n}`);
  }
  const mark = getComputedStyle(tabs[0].querySelector(".zpr-mark")).display;
  eq(mark, "grid", "badge drawn");
});

test("badge: menu line names what fails, deploys or blocks the merge", async () => {
  const tabs = [
    pr({ rollup: "FAILURE", checks: [check("lint", "FAILURE"), check("test", "SUCCESS")] }),
    pr({ state: "MERGED", mergedAt: new Date().toISOString(), deploy: [check("Vercel – web", null, "IN_PROGRESS")] }),
    pr({ rollup: "SUCCESS", merge: "BEHIND", review: "REVIEW_REQUIRED" }),
    pr({ rollup: "SUCCESS", merge: "DIRTY" }),
  ].map(n => open(n));
  await until(() => tabs.every(t => t.hasAttribute("zpr-state")), "badges");
  const menu = document.getElementById("tabContextMenu");
  const labels = [];
  for (const tab of tabs) {
    const event = new MouseEvent("contextmenu", { bubbles: true });
    tab.dispatchEvent(event);
    const shown = new Promise(r => menu.addEventListener("popupshown", r, { once: true }));
    menu.openPopup(tab, "after_start", 0, 0, true, false, event);
    await shown;
    labels.push(document.getElementById("zpr-context-status").getAttribute("label"));
    const hidden = new Promise(r => menu.addEventListener("popuphidden", r, { once: true }));
    menu.hidePopup();
    await hidden;
  }
  eq(labels, ["Failing: lint", "Deploying: Vercel – web", "Needs approval, behind uat", "Merge conflicts with uat"], "menu lines");
});

async function menuLine(tab) {
  const menu = document.getElementById("tabContextMenu");
  const event = new MouseEvent("contextmenu", { bubbles: true });
  tab.dispatchEvent(event);
  const shown = new Promise(r => menu.addEventListener("popupshown", r, { once: true }));
  menu.openPopup(tab, "after_start", 0, 0, true, false, event);
  await shown;
  const item = document.getElementById("zpr-context-status");
  const line = { label: item.hidden ? null : item.getAttribute("label"), enabled: !item.disabled };
  const hidden = new Promise(r => menu.addEventListener("popuphidden", r, { once: true }));
  menu.hidePopup();
  await hidden;
  return line;
}
const justMerged = () => new Date(Date.now() - 5 * 60_000).toISOString();

test("deploy: a production deployment decides, not a failed Vercel CI", async () => {
  const n = pr({
    state: "MERGED",
    mergedAt: justMerged(),
    deploy: [commitStatus("Vercel CI", "FAILURE"), commitStatus("Vercel – web", "SUCCESS"), commitStatus("Vercel – docs", "SUCCESS")],
    deployments: [deployment("Production – web", "SUCCESS")],
  });
  const tab = open(n);
  await until(() => badged(tab, "merged"), "badge");
  eq(tab.getAttribute("zpr-ci"), "success", "deploy badge");
  eq(await menuLine(tab), { label: "Failed after merge: Vercel CI", enabled: true }, "menu line");
});

test("deploy: before any deployment, the deploy statuses (Vercel CI isn't one)", async () => {
  const n = pr({
    state: "MERGED",
    mergedAt: justMerged(),
    deploy: [commitStatus("Vercel CI", "FAILURE"), commitStatus("Vercel – web", "PENDING")],
  });
  const tab = open(n);
  await until(() => badged(tab, "merged"), "badge");
  eq(tab.getAttribute("zpr-ci"), "pending", "deploy badge");
});

test("deploy: a project still building counts next to a finished deployment", async () => {
  const n = pr({
    state: "MERGED",
    mergedAt: justMerged(),
    deploy: [commitStatus("Vercel – web", "SUCCESS"), commitStatus("Vercel – api", "PENDING")],
    deployments: [deployment("Production – web", "SUCCESS")],
  });
  const tab = open(n);
  await until(() => badged(tab, "merged"), "badge");
  eq(tab.getAttribute("zpr-ci"), "pending", "deploy badge");
});

test("deploy: a failed production deployment is red, and says which", async () => {
  const n = pr({
    state: "MERGED",
    mergedAt: justMerged(),
    deploy: [commitStatus("Vercel – web", "FAILURE")],
    deployments: [deployment("Production – web", "FAILURE")],
  });
  const tab = open(n);
  await until(() => badged(tab, "merged"), "badge");
  eq(tab.getAttribute("zpr-ci"), "failure", "deploy badge");
  eq(await menuLine(tab), { label: "Deploy failed: Production – web", enabled: true }, "menu line");
});

test("deploy: a cancelled deploy counts once a later merge deployed", async () => {
  const mergedAt = justMerged();
  const n = pr({ state: "MERGED", mergedAt, deployments: [deployment("Production – web", "ERROR", mergedAt)] });
  LATER = [
    {
      oid: "later",
      committedDate: new Date(Date.parse(mergedAt) + 60_000).toISOString(),
      statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [] } },
      deployments: { nodes: [deployment("Production – web", "SUCCESS")] },
    },
  ];
  const tab = open(n);
  await until(() => badged(tab, "merged"), "badge");
  eq(tab.getAttribute("zpr-ci"), "success", "deploy badge");
});

test("after merge: a failed check opens under the PR, once", async () => {
  const n = pr({
    state: "MERGED",
    mergedAt: justMerged(),
    deploy: [commitStatus("Vercel CI", "FAILURE", "https://vercel.invalid/ci/run")],
    deployments: [deployment("Production – web", "SUCCESS")],
  });
  const tab = open(n);
  await until(() => badged(tab, "merged"), "badge");
  eq(treeOf(window, n).length, 0, "tree while in the background");
  gBrowser.selectedTab = tab;
  await until(() => treeOf(window, n).length === 1, "the failed check under the PR");
  gBrowser.removeTab(treeOf(window, n)[0]);
  gBrowser.selectedTab = gBrowser.tabs[0];
  await wait(100);
  gBrowser.selectedTab = tab;
  await wait(500);
  eq(treeOf(window, n).length, 0, "reopened after you closed it");
});

test("a PR GitHub can't show is cached, not asked for every time", async () => {
  const tab = open(999999);
  await until(() => github.calls >= 1, "the first read");
  await wait(300);
  const calls = github.calls;
  gBrowser.selectedTab = tab;
  await wait(500);
  eq(github.calls, calls, "requests after switching to it");
  assert(!tab.hasAttribute("zpr-state"), "no badge");
});

test("tree: opens when you first look at the PR, not in the background", async () => {
  const n = pr({ rollup: "FAILURE" }, { previews: ["https://preview.invalid/a"], failing: ["lint"], sentry: [11] });
  const tab = open(n);
  await until(() => badged(tab, "open"), "badge");
  await wait(300);
  eq(treeOf(window, n).length, 0, "tree while in the background");
  gBrowser.selectedTab = tab;
  await until(() => treeOf(window, n).length === 3, "tree of 3");
  const urls = await until(() => {
    const all = treeOf(window, n).map(urlOfTab);
    return all.every(Boolean) && all;
  }, "tree URLs");
  // Sentry sends you to its login page, so only its host is certain.
  eq([urls[0], urls[1], new URL(urls[2]).host.endsWith("sentry.io")], ["https://preview.invalid/a", "https://ci.invalid/lint", true], "tree URLs in order");
  gBrowser.selectedTab = gBrowser.tabs[0];
  await wait(100);
  gBrowser.selectedTab = tab;
  await wait(500);
  eq(treeOf(window, n).length, 3, "tree after looking again");
});

function urlOfTab(tab) {
  const spec = tab.linkedBrowser.currentURI.spec;
  return spec !== "about:blank" ? spec : SessionStore.getLazyTabValue(tab, "url") || null;
}

test("tree: retried when its details couldn't be read", async () => {
  const n = pr({ rollup: "FAILURE" }, { failing: ["lint"] });
  const tab = open(n);
  await until(() => badged(tab, "open"), "badge");
  github.fail = query => query.includes("comments(last") && { status: 502 };
  gBrowser.selectedTab = tab;
  await until(() => github.detailCalls >= 1, "details read");
  await wait(300);
  eq(tab.getAttribute("zpr-opened"), null, "marked opened after a failed read");
  github.fail = null;
  gBrowser.selectedTab = gBrowser.tabs[0];
  await wait(100);
  gBrowser.selectedTab = tab;
  await until(() => treeOf(window, n).length === 1, "tree on the second look");
});

test("tree: closes with its PR in one batch, and an undo brings it back", async () => {
  // Pages that load offline: a tab whose first load failed isn't saved for undo, whatever closes it.
  const n = pr({ rollup: "FAILURE" }, { previews: ["about:robots", "about:mozilla"] });
  const tab = open(n, { select: true });
  await until(() => treeOf(window, n).length === 2, "tree");
  const tree = treeOf(window, n);
  const saved = t => JSON.parse(SessionStore.getTabState(t)).entries?.length > 0;
  await until(() => tree.every(saved), "tree pages saved", 15000);
  const batches = [];
  const removeTabs = gBrowser.removeTabs;
  gBrowser.removeTabs = function (tabs, ...rest) {
    batches.push([...tabs]);
    return removeTabs.call(this, tabs, ...rest);
  };
  try {
    gBrowser.removeTab(tab);
  } finally {
    gBrowser.removeTabs = removeTabs;
  }
  eq(batches.length, 1, "closes");
  eq(new Set(batches[0]).size === 3 && [tab, ...tree].every(t => batches[0].includes(t)), true, "PR and tree in the one close");
  eq(batches[0].at(-1) === tab, true, "PR closes last, so its tree reopens under it");
  await until(() => !treeOf(window, n).length, "tree closed");
  // Gecko saves the PR tab's own page for undo on its own schedule; the tree's pages are saved above.
  const count = SessionStore.getLastClosedTabCount(window);
  assert(count === tree.length || count === tree.length + 1, `tabs in the last close: ${count}`);
  undoClose();
  await until(() => treeOf(window, n).length === 2, "tree back, still marked as the PR's");
});

test("tree: stays with its tab when the tab leaves the PR, and closes with it", async () => {
  const n = pr({ rollup: "FAILURE" }, { failing: ["lint"] });
  const tab = open(n, { select: true });
  await until(() => treeOf(window, n).length === 1, "tree");
  tab.linkedBrowser.fixupAndLoadURIString("https://example.invalid/elsewhere", {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await until(() => !tab.hasAttribute("zpr-key"), "badge gone after leaving the PR");
  await wait(300);
  eq(treeOf(window, n).length, 1, "tree after leaving");
  const second = pr({ rollup: "FAILURE" }, { failing: ["test"] });
  tab.linkedBrowser.fixupAndLoadURIString(url(second), {
    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
  });
  await until(() => treeOf(window, second).length === 1, "second PR's tree");
  eq(tab.getAttribute("zpr-opened"), `${keyOf(n)} ${keyOf(second)}`, "trees the tab holds");
  gBrowser.removeTab(tab);
  await until(() => !treeOf(window, n).length && !treeOf(window, second).length, "both trees closed");
});

test("tree: kept while another tab still shows the PR", async () => {
  const n = pr({ rollup: "FAILURE" }, { failing: ["lint"] });
  const first = open(n, { select: true });
  await until(() => treeOf(window, n).length === 1, "tree");
  const second = open(n);
  await until(() => badged(second, "open"), "second tab badged");
  gBrowser.removeTab(first);
  await wait(500);
  eq(treeOf(window, n).length, 1, "tree after closing one of two");
  gBrowser.removeTab(second);
  await until(() => !treeOf(window, n).length, "tree after closing the last");
});

test("reads: a request that never answers is dropped after 20 s", async () => {
  const n = pr({ rollup: "SUCCESS" });
  github.hang = true;
  const tab = open(n);
  await until(() => github.calls === 1, "the read");
  await wait(20_500);
  github.hang = false;
  const app = window.gZenPrTabs;
  eq(app.reading(keyOf(n)), false, "still reading after the timeout");
  gBrowser.selectedTab = tab;
  await until(() => badged(tab, "open"), "badge after switching to it");
});

test("reads: pause after GitHub's rate limit", async () => {
  github.fail = { status: 403, message: "secondary rate limit", headers: { "retry-after": "2" } };
  const a = open(pr({ rollup: "SUCCESS" }));
  await until(() => github.calls === 1, "the first read");
  github.fail = null;
  const b = open(pr({ rollup: "SUCCESS" }));
  await wait(800);
  eq(github.calls, 1, "requests while paused");
  await wait(1500);
  gBrowser.selectedTab = b;
  await until(() => badged(b, "open"), "badge once the pause ends");
  assert(!a.hasAttribute("zpr-state") || badged(a, "open"), "first tab");
});

test("gh: asked once, its token shared with new windows", async () => {
  Services.prefs.setStringPref("extensions.zenprtabs.ghPath", FAKE_GH);
  Services.prefs.clearUserPref("extensions.zenprtabs.token");
  try {
    restartApp(window);
    await until(() => window.gZenPrTabs?.cached, "restart");
    const a = open(pr({ rollup: "SUCCESS" }));
    await until(() => badged(a, "open"), "badge in the first window");
    eq(await ghCalls(), 1, "gh runs after the first read");
    const win = await openWindow();
    const b = open(pr({ rollup: "SUCCESS" }), { win });
    await until(() => badged(b, "open"), "badge in the second window");
    eq(await ghCalls(), 1, "gh runs after the second window's read");
    win.close();
    await wait(300);
    // Reading on after the window it borrowed from closed (a promise from it would never settle).
    const c = open(pr({ rollup: "SUCCESS" }));
    await until(() => badged(c, "open"), "badge after the other window closed");
  } finally {
    Services.prefs.clearUserPref("extensions.zenprtabs.ghPath");
    Services.prefs.setStringPref("extensions.zenprtabs.token", "test-token");
  }
});

test("windows: Zen's copy of a PR tab gets the badge, one read for both", async () => {
  const win = await openWindow();
  const n = pr({ rollup: "FAILURE", checks: [check("lint", "FAILURE")] });
  const tab = open(n);
  await until(() => badged(tab, "open"), "badge");
  const copy = await until(() => win.document.getElementById(tab.id), "Zen's copy in the other window");
  await until(() => badged(copy, "open") && copy.getAttribute("zpr-ci") === "failure", "badge on the copy");
  eq(github.calls, 1, "requests");
});

test("windows: a window opened later badges its copies", async () => {
  const n = pr({ rollup: "SUCCESS" });
  const tab = open(n);
  await until(() => badged(tab, "open"), "badge");
  const win = await openWindow();
  const copy = await until(() => win.document.getElementById(tab.id), "copy");
  await until(() => badged(copy, "open"), "badge on the copy");
});

test("windows: the tree closes in both windows, from either", async () => {
  for (const closeFrom of ["first", "second"]) {
    const win = windows().find(w => w !== window) ?? (await openWindow());
    const n = pr({ rollup: "FAILURE" }, { previews: ["https://preview.invalid/w"], failing: ["lint"] });
    const tab = open(n, { select: true });
    await until(() => treeOf(window, n).length === 2, "tree");
    await until(() => treeOf(win, n).length === 2, "tree marks on the copies");
    const target = closeFrom === "first" ? tab : win.document.getElementById(tab.id);
    target.ownerDocument.defaultView.gBrowser.removeTab(target);
    await until(
      () => !tabsFor(window, n).length && !treeOf(window, n).length && !tabsFor(win, n).length && !treeOf(win, n).length,
      `everything closed (closing from the ${closeFrom} window)`
    );
  }
});

test("pixels: the badge steps aside for Zen's sound bubble", async () => {
  const tab = open(pr({ rollup: "SUCCESS" }));
  await until(() => badged(tab, "open") && !tab.hasAttribute("busy"), "badge, page loaded");
  const display = () => getComputedStyle(tab.querySelector(".zpr-mark")).display;
  const expanded = Services.prefs.getBoolPref("zen.view.sidebar-expanded", true);
  try {
    Services.prefs.setBoolPref("zen.view.sidebar-expanded", false);
    await wait(500);
    eq(display(), "grid", "collapsed, quiet");
    tab.setAttribute("soundplaying", "true");
    await wait(100);
    eq(display(), "none", "collapsed, playing sound");
    Services.prefs.setBoolPref("zen.view.sidebar-expanded", true);
    await wait(500);
    eq(display(), "grid", "expanded, playing sound");
  } finally {
    tab.removeAttribute("soundplaying");
    Services.prefs.setBoolPref("zen.view.sidebar-expanded", expanded);
  }
});

test("stop: leaves nothing behind", async () => {
  const n = pr({ rollup: "FAILURE" }, { failing: ["lint"] });
  const tab = open(n, { select: true });
  await until(() => treeOf(window, n).length === 1, "tree");
  const wrapped = gBrowser.removeTab;
  window.gZenPrTabs.stop();
  eq(window.gZenPrTabs, undefined, "gZenPrTabs");
  eq(gBrowser.tabs.filter(t => t.hasAttribute("zpr-key") || t.querySelector(".zpr-icon")).length, 0, "badged tabs");
  eq(document.querySelectorAll("[id^=zpr-context]").length, 0, "menu items");
  assert(gBrowser.removeTab !== wrapped, "removeTab unwrapped");
  gBrowser.removeTab(tab);
  await wait(300);
  eq(treeOf(window, n).length, 1, "tree after closing the PR with the add-on stopped");
});

// ------------------------------------------------------------------ run

await window.gZenStartup?.promiseInitialized;
Services.prefs.setStringPref("extensions.zenprtabs.token", "test-token");
Services.prefs.setIntPref("extensions.zenprtabs.pollSeconds", 3600); // reads come from loads and switches only
stubFetch(window);
window.focus();

const results = [];
for (const { name, fn } of tests) {
  if (ONLY && !name.includes(ONLY)) {
    continue;
  }
  try {
    await reset();
    await fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, error: `${e.message}\n${(e.stack ?? "").split("\n").slice(0, 3).join("\n")}` });
  }
}
await reset();
return { tests: results };
