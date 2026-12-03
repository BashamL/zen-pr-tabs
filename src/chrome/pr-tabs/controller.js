/* Wires it together: notices tabs showing a PR, reads those PRs from GitHub
 * (on load, on switching to the tab, and every pollSeconds while you're
 * around), draws the badge, opens a PR's tree the first time you look at it,
 * and closes the tree with the last tab showing that PR.
 *
 * The instance is window.gZenPrTabs (see pr-tabs.uc.js). */
"use strict";

const STALE_MS = 15_000; // a PR you switch to or load is re-read when older than this
const FINAL_STALE_MS = 10 * 60_000; // closed PRs and finished deploys rarely change
const DEPLOY_WAIT_MS = 30 * 60_000; // how long after a merge a deploy may still appear
const IDLE_MS = 10 * 60_000; // no polling after this long without input
const MIN_POLL_SECONDS = 15;

class PrTabs {
  github = new GitHub();
  tree = new PrTree();
  /** PR key -> { info, at } */
  #cache = new Map();
  /** PR key -> the read in flight for it */
  #reading = new Map();
  #timer = null;
  #cleanups = [];
  #stopped = false;

  init() {
    for (const tab of gBrowser.tabs) {
      this.tree.restore(tab);
      const pr = parsePr(urlOf(tab));
      if (pr) {
        decorate(tab, pr.key, this.#lookup(pr.key)?.info ?? null);
        // PRs already open when the add-on starts never open a tree on their own.
        if (!this.tree.wasOpened(tab, pr.key)) {
          this.tree.markOpened(tab, pr.key);
        }
      }
    }

    gBrowser.addTabsProgressListener(this);
    const events = ["TabClose", "TabSelect", "SSTabRestoring"];
    for (const type of events) {
      window.addEventListener(type, this);
    }
    document.addEventListener("visibilitychange", this);
    this.#cleanups.push(
      () => {
        gBrowser.removeTabsProgressListener(this);
        for (const type of events) {
          window.removeEventListener(type, this);
        }
        document.removeEventListener("visibilitychange", this);
      },
      this.#wrapRemoveTab(),
      this.#createMenu()
    );

    const poll = () => {
      this.#pollOnce();
      this.#timer = setTimeout(poll, Math.max(MIN_POLL_SECONDS, pref("pollSeconds")) * 1000);
    };
    poll();
    this.#cleanups.push(() => clearTimeout(this.#timer));
  }

  uninit() {
    this.#stopped = true; // reads still in flight must not redecorate afterwards
    for (const cleanup of this.#cleanups.reverse()) {
      try {
        cleanup();
      } catch (e) {
        console.error(e);
      }
    }
    this.#cleanups = [];
    for (const tab of gBrowser.tabs) {
      undecorate(tab);
    }
  }

  /** What this window last read for a PR (other windows look here before asking GitHub). */
  cached(key) {
    return this.#cache.get(key) ?? null;
  }

  // ------------------------------------------------------------- events

  /** A tab starts loading a PR: read it while GitHub's page is still on its way. */
  onStateChange(browser, webProgress, request, flags) {
    const { STATE_START, STATE_IS_NETWORK } = Ci.nsIWebProgressListener;
    if (!webProgress?.isTopLevel || (flags & (STATE_START | STATE_IS_NETWORK)) !== (STATE_START | STATE_IS_NETWORK)) {
      return;
    }
    let url;
    try {
      url = request.QueryInterface(Ci.nsIChannel).URI.spec;
    } catch {
      return;
    }
    const tab = gBrowser.getTabForBrowser(browser);
    if (tab && parsePr(url)) {
      this.#onUrl(tab, url);
    }
  }

  onLocationChange(browser, webProgress, request, location) {
    if (!webProgress?.isTopLevel) {
      return;
    }
    const tab = gBrowser.getTabForBrowser(browser);
    if (tab) {
      this.#onUrl(tab, location.spec);
    }
  }

  handleEvent(event) {
    const tab = event.target;
    switch (event.type) {
      case "TabClose":
        this.#onClose(tab);
        break;
      case "TabSelect":
        this.#onSeen(tab);
        break;
      case "SSTabRestoring":
        this.tree.restore(tab);
        this.#onUrl(tab, urlOf(tab));
        break;
      case "visibilitychange":
        if (!document.hidden) {
          this.#pollOnce();
        }
        break;
    }
  }

  #onUrl(tab, url) {
    const pr = parsePr(url);
    if (!pr) {
      if (tab.hasAttribute(ATTR.key)) {
        undecorate(tab);
      }
      return;
    }
    decorate(tab, pr.key, this.#lookup(pr.key)?.info ?? null);
    // `pr`, not the tab's address: while a load starts, that is still the old page.
    this.#onSeen(tab, pr);
  }

  /** A PR tab was loaded or switched to: freshen it, and open its tree the first time. */
  #onSeen(tab, pr = tab.hasAttribute(ATTR.key) && parsePr(urlOf(tab))) {
    if (!pr) {
      return;
    }
    if (this.#isStale(pr.key, STALE_MS)) {
      this.#read([pr]);
    } else {
      this.#maybeOpenTree(tab, pr, this.#lookup(pr.key).info);
    }
  }

  #onClose(tab) {
    const key = tab.getAttribute(ATTR.key);
    if (!key || this.#stillShown(key, tab)) {
      return;
    }
    // Closes left by other close paths (a removeTabs batch, another add-on):
    // after the current close finishes, so it never nests inside it.
    setTimeout(() => {
      if (!this.#stopped && !this.#stillShown(key)) {
        this.tree.close(key);
      }
    }, 0);
  }

  #stillShown(key, except = null) {
    return gBrowser.tabs.some(t => t !== except && !t.closing && t.getAttribute(ATTR.key) === key);
  }

  /**
   * Closing a PR tab by hand (close button, middle click, the close shortcut)
   * also closes its tree in the same step, flagged as one multi-tab close so
   * a single "Reopen Closed Tab" brings the PR and its tree back together.
   */
  #wrapRemoveTab() {
    const ownProperty = Object.hasOwn(gBrowser, "removeTab");
    const original = gBrowser.removeTab;
    const self = this;
    const wrapped = function (tab, options = {}) {
      const key = !options.inMultiselection && !self.#stopped && tab?.getAttribute?.(ATTR.key);
      const tree = key && !self.#stillShown(key, tab) ? self.tree.closable(key).filter(t => t !== tab) : [];
      if (!tree.length) {
        return original.call(this, tab, options);
      }
      // The tree goes first: closed while still linked to the PR, it reopens
      // nested under it (Zen Tree Tabs unlinks children of a tab that closes).
      return this.removeTabs([...tree, tab], { animate: options.animate });
    };
    gBrowser.removeTab = wrapped;
    return () => {
      if (gBrowser.removeTab !== wrapped) {
        return; // someone wrapped it after us: leave the chain alone
      }
      if (ownProperty) {
        gBrowser.removeTab = original;
      } else {
        delete gBrowser.removeTab;
      }
    };
  }

  // ------------------------------------------------------------ reading

  /** The newest read of a PR in any window. */
  #lookup(key) {
    let best = this.#cache.get(key) ?? null;
    for (const win of Services.wm.getEnumerator("navigator:browser")) {
      const other = win !== window && !win.closed && win.gZenPrTabs?.cached?.(key);
      if (other && (!best || other.at > best.at)) {
        best = other;
      }
    }
    return best;
  }

  #isStale(key, maxAge) {
    const found = key && this.#lookup(key);
    return !found || Date.now() - found.at > maxAge;
  }

  /** Re-reads the PRs this window shows that are due, unless nobody is looking. */
  #pollOnce() {
    if (this.#stopped || document.hidden || this.#idleMs() > IDLE_MS) {
      return Promise.resolve();
    }
    const interval = Math.max(MIN_POLL_SECONDS, pref("pollSeconds")) * 1000;
    const due = [];
    for (const tab of gBrowser.tabs) {
      const pr = tab.hasAttribute(ATTR.key) && !tab.closing && parsePr(urlOf(tab));
      if (!pr) {
        continue;
      }
      const found = this.#lookup(pr.key);
      const final = found && isSettled(found.info);
      // A little early, so a read that lands just after the last poll isn't skipped a whole round.
      if (this.#isStale(pr.key, (final ? FINAL_STALE_MS : interval) - 5000)) {
        due.push(pr);
      } else if (found) {
        decorate(tab, pr.key, found.info); // another window read it
      }
    }
    return this.#read(due);
  }

  #idleMs() {
    try {
      return Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService).idleTime;
    } catch {
      return 0;
    }
  }

  /** Reads `prs` (joining reads already in flight) and redraws every tab showing them. */
  async #read(prs) {
    const fresh = prs.filter(pr => !this.#reading.has(pr.key));
    if (fresh.length) {
      const request = this.github.readStatus(fresh);
      for (const pr of fresh) {
        this.#reading.set(pr.key, request);
      }
      request
        .then(infos => {
          const at = Date.now();
          for (const [key, info] of infos) {
            if (info) {
              this.#cache.set(key, { info, at });
            }
          }
          if (!this.#stopped) {
            this.#apply(infos);
          }
        })
        .catch(e => this.github.warnOnce(e))
        .finally(() => {
          for (const pr of fresh) {
            if (this.#reading.get(pr.key) === request) {
              this.#reading.delete(pr.key);
            }
          }
        });
    }
    await Promise.allSettled(prs.map(pr => this.#reading.get(pr.key)).filter(Boolean));
  }

  #apply(infos) {
    for (const tab of gBrowser.tabs) {
      const key = tab.getAttribute(ATTR.key);
      const info = key && infos.get(key);
      if (!info || tab.closing) {
        continue;
      }
      decorate(tab, key, info);
      if (tab.selected) {
        this.#maybeOpenTree(tab, prFromKey(key), info);
      }
    }
  }

  /** Opens a PR's tree the first time its tab is looked at, while the PR is open. */
  async #maybeOpenTree(tab, pr, info) {
    if (!pr || !tab.selected || !pref("autoTree") || this.tree.wasOpened(tab, pr.key)) {
      return;
    }
    if (!["open", "draft"].includes(info?.state)) {
      return;
    }
    this.tree.markOpened(tab, pr.key);
    await this.#openTree(tab, pr);
  }

  async #openTree(tab, pr) {
    let details;
    try {
      details = await this.github.readDetails(pr);
    } catch (e) {
      this.github.warnOnce(e);
      return;
    }
    if (details && !this.#stopped && tab.isConnected && !tab.closing && parsePr(urlOf(tab))?.key === pr.key) {
      this.tree.open(tab, pr.key, details);
    }
  }

  // -------------------------------------------------------- context menu

  #createMenu() {
    const menu = document.getElementById("tabContextMenu");
    if (!menu) {
      return () => {};
    }
    const contextPr = () => {
      const tab = TabContextMenu.contextTab;
      const pr = tab && parsePr(urlOf(tab));
      return pr ? { tab, pr } : null;
    };
    const item = (id, label, run) => {
      const el = document.createXULElement("menuitem");
      el.id = id;
      el.setAttribute("label", label);
      el.addEventListener("command", () => {
        const context = contextPr();
        if (context) {
          run(context.tab, context.pr);
        }
      });
      return el;
    };
    const status = item("zpr-context-status", "", async (tab, pr) => {
      let url = this.#lookup(pr.key)?.info.actionUrl;
      if (!url) {
        url = (await this.github.readDetails(pr).catch(e => this.github.warnOnce(e)))?.failedCheckUrl;
      }
      if (url) {
        gBrowser.addTrustedTab(url, { openerBrowser: tab.linkedBrowser });
      }
    });
    const open = item("zpr-context-open", "Open PR Tree", (tab, pr) => {
      this.tree.markOpened(tab, pr.key);
      this.#openTree(tab, pr);
    });
    const close = item("zpr-context-close", "Close PR Tree", (tab, pr) => this.tree.close(pr.key));
    const refresh = item("zpr-context-refresh", "Refresh PR Status", (tab, pr) => {
      const prs = [pr, ...gBrowser.tabs.map(t => t.hasAttribute(ATTR.key) && parsePr(urlOf(t))).filter(Boolean)];
      this.#read(prs);
    });
    const separator = document.createXULElement("menuseparator");
    separator.id = "zpr-context-separator";
    const items = [status, open, close, refresh, separator];
    menu.prepend(...items);

    const onShowing = event => {
      if (event.target !== menu) {
        return;
      }
      const context = contextPr();
      for (const el of items) {
        el.hidden = !context;
      }
      if (!context) {
        return;
      }
      const info = this.#lookup(context.pr.key)?.info;
      const line = checksLine(info);
      status.hidden = !line;
      status.setAttribute("label", line ?? "");
      status.disabled = !(info?.actionUrl || (info?.phase === "checks" && info.failing.length));
      open.disabled = !info || !["open", "draft"].includes(info.state);
      close.disabled = !this.tree.closable(context.pr.key).length;
    };
    menu.addEventListener("popupshowing", onShowing);
    return () => {
      menu.removeEventListener("popupshowing", onShowing);
      for (const el of items) {
        el.remove();
      }
    };
  }
}

/**
 * Whether a PR's status can wait FINAL_STALE_MS between reads: closed, or
 * merged with its deploy finished (or, half an hour on, never reported).
 */
function isSettled(info) {
  if (info.state === "closed") {
    return true;
  }
  if (info.state !== "merged" || info.ci === "pending") {
    return false;
  }
  return info.ci !== null || Date.now() - Date.parse(info.mergedAt) > DEPLOY_WAIT_MS;
}

this.PrTabs = PrTabs;
