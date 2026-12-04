/* The PR icon and check mark drawn over a tab's favicon. The stylesheet does
 * the drawing from the attributes; this only sets them and adds two empty
 * elements to the tab's icon stack. */
"use strict";

const ATTR = {
  key: "zpr-key", // owner/repo#number of the PR the tab shows
  state: "zpr-state", // open | draft | merged | closed
  ci: "zpr-ci", // the badge: success | failure | pending | blocked | waiting (see badgeOf)
};
const XHTML = "http://www.w3.org/1999/xhtml";

function setOrRemove(el, name, value) {
  if (value == null) {
    el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

/**
 * The same tab in Zen's other windows. Zen keeps a copy of every tab in every
 * window, sharing the tab's id; only the window you last looked at it in holds
 * the page, the others a blank placeholder that never sees the PR load.
 */
function mirrorsOf(tab) {
  if (!tab.id) {
    return [];
  }
  const mirrors = [];
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    // ownerDocument, not ownerGlobal: recent Gecko dropped ownerGlobal.
    const other = win.document !== tab.ownerDocument && !win.closed && win.document.getElementById(tab.id);
    if (other && other !== tab && other.localName === "tab" && !other.closing) {
      mirrors.push(other);
    }
  }
  return mirrors;
}

/** Marks `tab` and its copies in other windows as showing PR `key`; `info` null keeps the favicon until the PR is read. */
function decorate(tab, key, info) {
  for (const t of [tab, ...mirrorsOf(tab)]) {
    paint(t, key, info);
  }
}

function paint(tab, key, info) {
  setOrRemove(tab, ATTR.key, key);
  setOrRemove(tab, ATTR.state, info?.state ?? null);
  setOrRemove(tab, ATTR.ci, info?.badge !== undefined ? info.badge : badgeOf(info));
  const stack = tab.querySelector(".tab-icon-stack");
  if (stack && !stack.querySelector(":scope > .zpr-icon")) {
    for (const name of ["zpr-icon", "zpr-mark"]) {
      const el = tab.ownerDocument.createElementNS(XHTML, "span");
      el.className = name;
      stack.append(el);
    }
  }
}

/** `mirrors` false for stop(), where every window clears its own tabs. */
function undecorate(tab, { mirrors = true } = {}) {
  for (const t of mirrors ? [tab, ...mirrorsOf(tab)] : [tab]) {
    for (const name of Object.values(ATTR)) {
      t.removeAttribute(name);
    }
    for (const el of t.querySelectorAll(".zpr-icon, .zpr-mark")) {
      el.remove();
    }
  }
}

/**
 * The badge a PR's status earns. Green only when it can merge: failing checks
 * and conflicts are red, running checks amber, and passing checks grey while
 * something else (a review, an out-of-date branch) still blocks the merge.
 * A merged PR's badge is its deploy.
 */
function badgeOf(info) {
  if (!info) {
    return null;
  }
  if (info.phase === "deploy") {
    return info.ci;
  }
  if (info.ci === "failure" || info.conflict) {
    return "failure";
  }
  if (info.ci === "pending") {
    return "pending";
  }
  if (info.blockers?.length) {
    return info.ci === "success" ? "blocked" : "waiting";
  }
  return info.ci;
}

/** One line for the context menu: what fails, runs, deploys or blocks the merge, or null. */
function statusLine(info) {
  const names = list => (list.length > 2 ? `${list.slice(0, 2).join(", ")} and ${list.length - 2} more` : list.join(", "));
  const deploy = info?.phase === "deploy";
  if (info?.failing.length) {
    return `${deploy ? "Deploy failed" : "Failing"}: ${names(info.failing)}`;
  }
  if (info?.conflict) {
    return `Merge conflicts with ${info.base}`;
  }
  if (info?.pending.length) {
    return `${deploy ? "Deploying" : "Running"}: ${names(info.pending)}`;
  }
  if (info?.blockers?.length) {
    const line = info.blockers.join(", ");
    return line[0].toUpperCase() + line.slice(1);
  }
  if (info?.failedAfterMerge?.length) {
    return `Failed after merge: ${names(info.failedAfterMerge)}`;
  }
  return null;
}
