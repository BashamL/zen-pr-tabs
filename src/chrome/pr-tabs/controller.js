/* Wires it together: notices tabs showing a PR, reads those PRs from GitHub
 * (on load and then every pollSeconds), draws the badge, opens a new PR's tree
 * once, and closes the tree with the last tab showing that PR.
 *
 * The instance is window.gZenPrTabs (see pr-tabs.uc.js). */
"use strict";

const STALE_MS = 15_000;
const FINAL_STALE_MS = 10 * 60_000; // merged and closed PRs rarely change

class PrTabs {
  github = new GitHub();
  tree = new PrTree();
  /** PR key -> { info, at } */
  #cache = new Map();
  #running = null;
  #again = false;
  #timer = null;
  #cleanups = [];

  init() {
    for (const tab of gBrowser.tabs) {
      this.tree.restore(tab);
      const pr = parsePr(urlOf(tab));
      if (pr) {
        decorate(tab, pr.key, null);
        // PRs already open when the add-on starts never open a tree on their own.
        if (!this.tree.wasOpened(tab, pr.key)) {
          this.tree.markOpened(tab, pr.key);
        }
      }
    }

    gBrowser.addTabsProgressListener(this);
    for (const type of ["TabClose", "TabSelect", "SSTabRestoring"]) {
      window.addEventListener(type, this);
    }
    this.#cleanups.push(() => {
      gBrowser.removeTabsProgressListener(this);
      for (const type of ["TabClose", "TabSelect", "SSTabRestoring"]) {
        window.removeEventListener(type, this);
      }
    }, this.#createMenu());

    const poll = () => {
      this.refresh();
      this.#timer = setTimeout(poll, Math.max(15, pref("pollSeconds")) * 1000);
    };
    poll();
    this.#cleanups.push(() => clearTimeout(this.#timer));
  }

  uninit() {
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

  // ------------------------------------------------------------- events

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
        if (this.#isStale(tab.getAttribute(ATTR.key), STALE_MS)) {
          this.refresh();
        }
        break;
      case "SSTabRestoring":
        this.tree.restore(tab);
        this.#onUrl(tab, urlOf(tab));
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
    const cached = this.#cache.get(pr.key);
    decorate(tab, pr.key, cached?.info ?? null);
    if (this.#isStale(pr.key, STALE_MS)) {
      this.refresh();
    } else {
      this.#maybeOpenTree(tab, pr, cached.info);
    }
  }

  #onClose(tab) {
    const key = tab.getAttribute(ATTR.key);
    if (key && !gBrowser.tabs.some(t => t !== tab && !t.closing && t.getAttribute(ATTR.key) === key)) {
      this.tree.close(key);
    }
  }

  // ------------------------------------------------------------ reading

  #isStale(key, maxAge) {
    const cached = key && this.#cache.get(key);
    return !cached || Date.now() - cached.at > maxAge;
  }

  /** Reads every PR shown in this window. Calls during a read run once more after it. */
  refresh() {
    if (this.#running) {
      this.#again = true;
      return this.#running;
    }
    this.#running = this.#read().finally(() => {
      this.#running = null;
      if (this.#again) {
        this.#again = false;
        this.refresh();
      }
    });
    return this.#running;
  }

  async #read() {
    const tabs = gBrowser.tabs.filter(t => t.hasAttribute(ATTR.key) && !t.closing);
    const prs = tabs
      .map(t => parsePr(urlOf(t)))
      .filter(pr => pr && this.#isStale(pr.key, ["merged", "closed"].includes(this.#cache.get(pr.key)?.info.state) ? FINAL_STALE_MS : STALE_MS - 1000));
    if (!prs.length) {
      return;
    }
    let infos;
    try {
      infos = await this.github.read(prs);
    } catch (e) {
      this.github.warnOnce(e);
      return;
    }
    const at = Date.now();
    for (const [key, info] of infos) {
      if (info) {
        this.#cache.set(key, { info, at });
      }
    }
    for (const tab of tabs) {
      const pr = !tab.closing && tab.isConnected && parsePr(urlOf(tab));
      const info = pr && infos.get(pr.key);
      if (info) {
        decorate(tab, pr.key, info);
        this.#maybeOpenTree(tab, pr, info);
      }
    }
  }

  #maybeOpenTree(tab, pr, info) {
    if (!pref("autoTree") || this.tree.wasOpened(tab, pr.key) || !["open", "draft"].includes(info.state)) {
      return;
    }
    this.tree.markOpened(tab, pr.key);
    this.tree.open(tab, pr.key, info);
  }

  // -------------------------------------------------------- context menu

  #createMenu() {
    const menu = document.getElementById("tabContextMenu");
    if (!menu) {
      return () => {};
    }
    const item = (id, label, run) => {
      const el = document.createXULElement("menuitem");
      el.id = id;
      el.setAttribute("label", label);
      el.addEventListener("command", () => {
        const tab = TabContextMenu.contextTab;
        const pr = tab && parsePr(urlOf(tab));
        if (pr) {
          run(tab, pr);
        }
      });
      return el;
    };
    const status = document.createXULElement("menuitem");
    status.id = "zpr-context-status";
    status.addEventListener("command", () => {
      const pr = parsePr(urlOf(TabContextMenu.contextTab));
      const url = pr && this.#cache.get(pr.key)?.info.failedCheckUrl;
      if (url) {
        gBrowser.addTrustedTab(url, { openerBrowser: TabContextMenu.contextTab.linkedBrowser });
      }
    });
    const open = item("zpr-context-open", "Open PR Tree", async (tab, pr) => {
      if (this.#isStale(pr.key, STALE_MS)) {
        await this.refresh();
      }
      const info = this.#cache.get(pr.key)?.info;
      if (info) {
        this.tree.markOpened(tab, pr.key);
        this.tree.open(tab, pr.key, info);
      }
    });
    const close = item("zpr-context-close", "Close PR Tree", (tab, pr) => this.tree.close(pr.key));
    const refresh = item("zpr-context-refresh", "Refresh PR Status", () => this.refresh());
    const separator = document.createXULElement("menuseparator");
    separator.id = "zpr-context-separator";
    const items = [status, open, close, refresh, separator];
    menu.prepend(...items);

    const onShowing = event => {
      if (event.target !== menu) {
        return;
      }
      const tab = TabContextMenu.contextTab;
      const pr = tab && parsePr(urlOf(tab));
      for (const el of items) {
        el.hidden = !pr;
      }
      if (!pr) {
        return;
      }
      const info = this.#cache.get(pr.key)?.info;
      const line = checksLine(info);
      status.hidden = !line;
      status.setAttribute("label", line ?? "");
      status.disabled = !info?.failedCheckUrl;
      open.disabled = !info;
      close.disabled = !this.tree.ownedBy(pr.key).length;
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

this.PrTabs = PrTabs;
