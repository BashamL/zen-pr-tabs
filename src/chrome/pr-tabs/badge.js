/* The PR icon and check mark drawn over a tab's favicon. The stylesheet does
 * the drawing from the attributes; this only sets them and adds two empty
 * elements to the tab's icon stack. */
"use strict";

const ATTR = {
  key: "zpr-key", // owner/repo#number of the PR the tab shows
  state: "zpr-state", // open | draft | merged | closed
  ci: "zpr-ci", // success | failure | pending
};
const XHTML = "http://www.w3.org/1999/xhtml";

function setOrRemove(el, name, value) {
  if (value == null) {
    el.removeAttribute(name);
  } else if (el.getAttribute(name) !== value) {
    el.setAttribute(name, value);
  }
}

/** Marks `tab` as showing PR `key`; `info` null keeps the favicon until the PR is read. */
function decorate(tab, key, info) {
  setOrRemove(tab, ATTR.key, key);
  setOrRemove(tab, ATTR.state, info?.state ?? null);
  setOrRemove(tab, ATTR.ci, info?.ci ?? null);
  const stack = tab.querySelector(".tab-icon-stack");
  if (stack && !stack.querySelector(":scope > .zpr-icon")) {
    for (const name of ["zpr-icon", "zpr-mark"]) {
      const el = document.createElementNS(XHTML, "span");
      el.className = name;
      stack.append(el);
    }
  }
}

function undecorate(tab) {
  for (const name of Object.values(ATTR)) {
    tab.removeAttribute(name);
  }
  for (const el of tab.querySelectorAll(".zpr-icon, .zpr-mark")) {
    el.remove();
  }
}

/** One line for the context menu: what's failing or still running (checks, or a merged PR's deploy), or null. */
function checksLine(info) {
  const names = list => (list.length > 2 ? `${list.slice(0, 2).join(", ")} and ${list.length - 2} more` : list.join(", "));
  const deploy = info?.phase === "deploy";
  if (info?.failing.length) {
    return `${deploy ? "Deploy failed" : "Failing"}: ${names(info.failing)}`;
  }
  if (info?.pending.length) {
    return `${deploy ? "Deploying" : "Running"}: ${names(info.pending)}`;
  }
  return null;
}
