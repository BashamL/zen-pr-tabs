/* A PR's related tabs: its preview deployments, the first failing check and
 * the Sentry issues it links. They open right after the PR tab (or nested
 * under it when Zen Tree Tabs is installed) and close with it.
 *
 * Both marks are saved in the session so a restart neither reopens a tree nor
 * forgets which tabs belong to which PR:
 *   zpr-owner   on a related tab: the key of the PR it was opened for
 *   zpr-opened  on a PR tab: the key of the PR whose tree it already opened */
"use strict";

const OWNER = "zpr-owner";
const OPENED = "zpr-opened";
const SESSION_KEYS = { [OWNER]: "zenPrTabs.owner", [OPENED]: "zenPrTabs.opened" };

/** The URL a tab shows, also for a tab that hasn't loaded since the restart. */
function urlOf(tab) {
  const spec = tab.linkedBrowser?.currentURI?.spec;
  if (spec && spec !== "about:blank") {
    return spec;
  }
  try {
    return SessionStore.getLazyTabValue(tab, "url") || spec || "";
  } catch {
    return spec ?? "";
  }
}

class PrTree {
  restore(tab) {
    for (const [attr, key] of Object.entries(SESSION_KEYS)) {
      setOrRemove(tab, attr, SessionStore.getCustomTabValue(tab, key) || null);
    }
  }

  #mark(tab, attr, value) {
    tab.setAttribute(attr, value);
    SessionStore.setCustomTabValue(tab, SESSION_KEYS[attr], value);
  }

  wasOpened(tab, key) {
    return tab.getAttribute(OPENED) === key;
  }

  markOpened(tab, key) {
    this.#mark(tab, OPENED, key);
  }

  unmarkOpened(tab, key) {
    if (this.wasOpened(tab, key)) {
      tab.removeAttribute(OPENED);
      SessionStore.deleteCustomTabValue(tab, SESSION_KEYS[OPENED]);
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
