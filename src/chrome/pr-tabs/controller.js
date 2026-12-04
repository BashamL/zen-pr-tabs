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
const AFTER_MERGE_MS = 24 * 60 * 60_000; // a check failing after a merge opens under the PR only this soon after it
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
    const events = ["TabOpen", "TabClose", "TabSelect", "SSTabRestoring"];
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

    const idle = idleService();
    if (idle) {
      const observer = { observe: (_subject, topic) => topic === "active" && this.#pollOnce() };
      idle.addIdleObserver(observer, IDLE_MS / 1000);
      this.#cleanups.push(() => idle.removeIdleObserver(observer, IDLE_MS / 1000));
    }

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
      undecorate(tab, { mirrors: false });
    }
  }

  /** What this window last read for a PR (other windows look here before asking GitHub). */
  cached(key) {
    return this.#cache.get(key) ?? null;
  }

  /** Whether this window is reading a PR right now; other windows wait for it to share the result. */
  reading(key) {
    return this.#reading.has(key);
  }

  /** Another window's read: draw it here too. */
  receive(infos) {
    if (!this.#stopped) {
      this.#apply(infos);
    }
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
      case "TabOpen":
        // Zen gives a copy of a tab from another window its id only after this event.
        setTimeout(() => this.#adoptMirror(tab), 0);
        break;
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
    // Zen moving the page to another window leaves this copy blank: not a navigation.
    if (url === "about:blank" && mirrorsOf(tab).some(pageUrl)) {
      return;
    }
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
  #onSeen(tab, pr = prFromKey(tab.getAttribute(ATTR.key))) {
    if (!pr) {
      return;
    }
    if (this.#isStale(pr.key, STALE_MS)) {
      this.#read([pr]);
    } else {
      this.#maybeOpenTree(tab, pr, this.#lookup(pr.key).info);
      this.#maybeOpenFailedAfterMerge(tab, pr, this.#lookup(pr.key).info);
    }
  }

  #onClose(tab) {
    const keys = this.#treeKeysOf(tab).filter(key => !this.#stillHeld(key, tab));
    if (!keys.length) {
      return;
    }
    // Closes left by other close paths (a removeTabs batch, another add-on):
    // after the current close finishes, so it never nests inside it.
    setTimeout(() => {
      for (const key of keys) {
        if (!this.#stopped && !this.#stillHeld(key)) {
          this.tree.close(key);
        }
      }
    }, 0);
  }

  /** A copy Zen just made of a tab in another window takes that tab's PR and tree marks. */
  #adoptMirror(tab) {
    if (this.#stopped || tab.closing || !tab.isConnected) {
      return;
    }
    const mirror = mirrorsOf(tab).find(m => m.hasAttribute(ATTR.key) || m.hasAttribute(OWNER) || m.hasAttribute(OPENED));
    if (!mirror) {
      return;
    }
    this.tree.restore(tab);
    const key = mirror.getAttribute(ATTR.key);
    if (key) {
      paint(tab, key, { state: mirror.getAttribute(ATTR.state), badge: mirror.getAttribute(ATTR.ci) });
    }
  }

  /** The PRs whose trees go with `tab`: the one it shows, and every one whose tree it opened. */
  #treeKeysOf(tab) {
    return [...new Set([tab.getAttribute(ATTR.key), ...this.tree.openedKeys(tab)].filter(Boolean))];
  }

  /** Whether a tab other than `except` still shows PR `key` or opened its tree. */
  #stillHeld(key, except = null) {
    return gBrowser.tabs.some(
      t => t !== except && !t.closing && (t.getAttribute(ATTR.key) === key || this.tree.wasOpened(t, key))
    );
  }

  /** The tabs closing `tab` should take with it. */
  #treeClosingWith(tab) {
    return this.#treeKeysOf(tab)
      .filter(key => !this.#stillHeld(key, tab))
      .flatMap(key => this.tree.closable(key))
      .filter(t => t !== tab);
  }

  /**
   * Closing a tab by hand (close button, middle click, the close shortcut)
   * also closes the trees it holds in the same step, flagged as one multi-tab
   * close so a single "Reopen Closed Tab" brings the PR and its tree back
   * together.
   */
  #wrapRemoveTab() {
    const ownProperty = Object.hasOwn(gBrowser, "removeTab");
    const original = gBrowser.removeTab;
    const self = this;
    const wrapped = function (tab, options = {}) {
      const tree = options.inMultiselection || self.#stopped || !tab?.getAttribute ? [] : self.#treeClosingWith(tab);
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
    for (const app of otherWindowApps()) {
      const other = app.cached?.(key);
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
      const pr = !tab.closing && prFromKey(tab.getAttribute(ATTR.key));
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
    return idleService()?.idleTime ?? 0;
  }

  /**
   * Reads `prs` and redraws every tab showing them, in every window. A PR
   * already being read, here or in another window, isn't asked for twice:
   * whichever window reads it shares the result.
   */
  async #read(prs) {
    const waits = new Set();
    const fresh = [];
    for (const pr of prs) {
      const own = this.#reading.get(pr.key);
      if (own) {
        waits.add(own);
      } else if (!this.#readingElsewhere(pr.key)) {
        fresh.push(pr);
      }
    }
    if (fresh.length) {
      const request = this.github.readStatus(fresh);
      for (const pr of fresh) {
        this.#reading.set(pr.key, request);
      }
      request
        .then(infos => {
          const at = Date.now();
          // A PR GitHub can't show (gone, or no access) is cached too, so it isn't asked for every poll.
          for (const [key, info] of infos) {
            this.#cache.set(key, { info, at });
          }
          if (!this.#stopped) {
            this.#apply(infos);
            for (const app of otherWindowApps()) {
              try {
                app.receive?.(infos);
              } catch (e) {
                console.error(e);
              }
            }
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
      waits.add(request);
    }
    await Promise.allSettled(waits);
  }

  #readingElsewhere(key) {
    for (const app of otherWindowApps()) {
      if (app.reading?.(key) === true) {
        return true;
      }
    }
    return false;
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
        this.#maybeOpenFailedAfterMerge(tab, prFromKey(key), info);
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
    if (!(await this.#openTree(tab, pr))) {
      this.tree.unmarkOpened(tab, pr.key); // GitHub didn't answer: try again next time
    }
  }

  /**
   * A check that failed on a merged PR's merge commit (Vercel CI, say) opens in
   * its tree the first time you look at the PR after it failed, while the
   * merge is recent.
   */
  #maybeOpenFailedAfterMerge(tab, pr, info) {
    const mark = `${pr?.key}!merge`;
    if (
      !pr ||
      !tab.selected ||
      !pref("autoTree") ||
      info?.state !== "merged" ||
      !info.failedAfterMergeUrl ||
      Date.now() - Date.parse(info.mergedAt) > AFTER_MERGE_MS ||
      this.tree.wasOpened(tab, mark)
    ) {
      return;
    }
    this.tree.markOpened(tab, mark);
    this.tree.open(tab, pr.key, { previews: [], failedCheckUrl: info.failedAfterMergeUrl, sentry: [] });
  }

  /** Opens a PR's tree; false when its details couldn't be read. */
  async #openTree(tab, pr) {
    let details;
    try {
      details = await this.github.readDetails(pr);
    } catch (e) {
      this.github.warnOnce(e);
      return false;
    }
    if (details && !this.#stopped && tab.isConnected && !tab.closing && tab.getAttribute(ATTR.key) === pr.key) {
      this.tree.open(tab, pr.key, details);
    }
    return Boolean(details);
  }

  // -------------------------------------------------------- context menu

  #createMenu() {
    const menu = document.getElementById("tabContextMenu");
    if (!menu) {
      return () => {};
    }
    const contextPr = () => {
      const tab = TabContextMenu.contextTab;
      // The mark first: a tab still loading its first page has no address yet.
      const pr = tab && (prFromKey(tab.getAttribute(ATTR.key)) ?? parsePr(urlOf(tab)));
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
      let url = this.#lookup(pr.key)?.info?.actionUrl;
      if (!url) {
        url = (await this.github.readDetails(pr).catch(e => this.github.warnOnce(e)))?.failedCheckUrl;
      }
      if (!url) {
        return;
      }
      // Under the PR, so it closes with its tree; switched to if it's open already.
      const existing = gBrowser.tabs.find(t => !t.closing && urlOf(t) === url);
      if (!existing) {
        this.tree.open(tab, pr.key, { previews: [], failedCheckUrl: url, sentry: [] });
      }
      gBrowser.selectedTab = existing ?? this.tree.ownedBy(pr.key).at(-1) ?? gBrowser.selectedTab;
    });
    const open = item("zpr-context-open", "Open PR Tree", (tab, pr) => {
      this.tree.markOpened(tab, pr.key);
      this.#openTree(tab, pr);
    });
    const close = item("zpr-context-close", "Close PR Tree", (tab, pr) => this.tree.close(pr.key));
    const refresh = item("zpr-context-refresh", "Refresh PR Status", (tab, pr) => {
      const prs = [pr, ...gBrowser.tabs.map(t => prFromKey(t.getAttribute(ATTR.key))).filter(Boolean)];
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
      const line = statusLine(info);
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
 * Whether a PR's status can wait FINAL_STALE_MS between reads: closed, merged
 * with its deploy finished (or, half an hour on, never reported), or not
 * readable at all.
 */
function isSettled(info) {
  if (!info || info.state === "closed") {
    return true;
  }
  if (info.state !== "merged" || info.ci === "pending") {
    return false;
  }
  return info.ci !== null || Date.now() - Date.parse(info.mergedAt) > DEPLOY_WAIT_MS;
}

function idleService() {
  try {
    return Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService);
  } catch {
    return null;
  }
}

this.PrTabs = PrTabs;
