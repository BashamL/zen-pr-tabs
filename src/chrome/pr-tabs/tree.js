/* A PR's related tabs: its preview deployments, the first failing check and
 * the Sentry issues it links. They open right after the PR tab (or nested
 * under it when Zen Tree Tabs is installed) and close with it.
 *
 * A tree belongs to the tab that opened it: it stays open when that tab goes
 * on to another page, and closes when that tab closes, unless another tab
 * still shows the PR.
 *
 * Both marks are saved in the session so a restart neither reopens a tree nor
 * forgets which tabs belong to which PR, and copied to the tab's copies in
 * Zen's other windows:
 *   zpr-owner   on a related tab: the key of the PR it was opened for
 *   zpr-opened  on a PR tab: the keys (space-separated) of the PRs whose trees
 *               it opened, newest last */
"use strict";

const OWNER = "zpr-owner";
const OPENED = "zpr-opened";
const SESSION_KEYS = { [OWNER]: "zenPrTabs.owner", [OPENED]: "zenPrTabs.opened" };
const MAX_OPENED = 20;

/** The URL a tab shows: also for a tab that hasn't loaded since the restart, or a copy of one in another window. */
function urlOf(tab) {
  const own = pageUrl(tab);
  if (own) {
    return own;
  }
  for (const mirror of mirrorsOf(tab)) {
    const url = pageUrl(mirror);
    if (url) {
      return url;
    }
  }
  return "";
}

function pageUrl(tab) {
  const spec = tab.linkedBrowser?.currentURI?.spec;
  if (spec && spec !== "about:blank") {
    return spec;
  }
  try {
    return SessionStore.getLazyTabValue(tab, "url") || "";
  } catch {
    return "";
  }
}

class PrTree {
  restore(tab) {
    const mirror = mirrorsOf(tab)[0];
    for (const [attr, key] of Object.entries(SESSION_KEYS)) {
      const value = SessionStore.getCustomTabValue(tab, key) || mirror?.getAttribute(attr) || null;
      setOrRemove(tab, attr, value);
    }
  }

  #mark(tab, attr, value) {
    for (const t of [tab, ...mirrorsOf(tab)]) {
      if (value) {
        t.setAttribute(attr, value);
        SessionStore.setCustomTabValue(t, SESSION_KEYS[attr], value);
      } else {
        t.removeAttribute(attr);
        SessionStore.deleteCustomTabValue(t, SESSION_KEYS[attr]);
      }
    }
  }

  /** The PRs whose trees `tab` opened. */
  openedKeys(tab) {
    return (tab.getAttribute(OPENED) ?? "").split(" ").filter(Boolean);
  }

  wasOpened(tab, key) {
    return this.openedKeys(tab).includes(key);
  }

  markOpened(tab, key) {
    if (!this.wasOpened(tab, key)) {
      this.#mark(tab, OPENED, [...this.openedKeys(tab), key].slice(-MAX_OPENED).join(" "));
    }
  }

  unmarkOpened(tab, key) {
    if (this.wasOpened(tab, key)) {
      this.#mark(tab, OPENED, this.openedKeys(tab).filter(k => k !== key).join(" "));
    }
  }

  ownedBy(key) {
    return gBrowser.tabs.filter(t => t.getAttribute(OWNER) === key && !t.closing);
  }

  /** Opens what isn't open yet from `details` (see GitHub.readDetails); returns how many tabs it opened. */
  open(prTab, key, details) {
    const urls = [...details.previews, details.failedCheckUrl, ...details.sentry].filter(Boolean);
    const alreadyOpen = new Set(gBrowser.tabs.map(urlOf));
    let after = this.ownedBy(key).at(-1) ?? prTab;
    let count = 0;
    for (const url of urls) {
      if (alreadyOpen.has(url)) {
        continue;
      }
      const tab = gBrowser.addTrustedTab(url, { openerBrowser: prTab.linkedBrowser, inBackground: true });
      this.#mark(tab, OWNER, key);
      // Zen Tree Tabs nests it under its opener itself.
      if (!window.gZenTreeTabs && tab.parentElement === after.parentElement) {
        gBrowser.moveTabsAfter([tab], after);
      }
      after = tab;
      count++;
    }
    return count;
  }

  /** The tabs closing PR `key`'s last tab should take with it. */
  closable(key) {
    return this.ownedBy(key).filter(t => !t.pinned && t.isConnected);
  }

  close(key) {
    const tabs = this.closable(key);
    if (tabs.length) {
      gBrowser.removeTabs(tabs, { animate: false });
    }
  }
}
