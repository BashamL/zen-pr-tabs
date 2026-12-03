/* Runs in the parent process with chrome privileges: registers chrome/ as
 * chrome://zenprtabs/content/ and loads the window script into every browser
 * window, now and as new ones open. */
"use strict";

/* global ExtensionAPI, Services, Cc, Ci */

const ENTRY = "chrome://zenprtabs/content/pr-tabs.uc.js";
const BROWSER_WINDOW = "navigator:browser";
const WINDOW_READY = "browser-delayed-startup-finished";

this.zenPrTabs = class extends ExtensionAPI {
  onStartup() {
    const startup = Cc["@mozilla.org/addons/addon-manager-startup;1"].getService(Ci.amIAddonManagerStartup);
    const manifest = Services.io.newURI("manifest.json", null, this.extension.rootURI);
    this.chrome = startup.registerChrome(manifest, [["content", "zenprtabs", "chrome/"]]);
    // chrome:// caches outlive an add-on update; a fresh query string skips them.
    this.entry = `${ENTRY}?${this.extension.version}-${Date.now()}`;
    for (const win of Services.wm.getEnumerator(BROWSER_WINDOW)) {
      if (win.gBrowserInit?.delayedStartupFinished) {
        this.load(win);
      }
    }
    Services.obs.addObserver(this, WINDOW_READY);
  }

  onShutdown(isAppShutdown) {
    if (isAppShutdown) {
      return;
    }
    Services.obs.removeObserver(this, WINDOW_READY);
    for (const win of Services.wm.getEnumerator(BROWSER_WINDOW)) {
      if (win.gZenPrTabs?.scriptURL === this.entry) {
        win.gZenPrTabs.stop();
      }
    }
    this.chrome?.destruct();
    this.chrome = null;
    Services.obs.notifyObservers(null, "startupcache-invalidate");
  }

  observe(win, topic) {
    if (topic === WINDOW_READY && win.document?.documentElement.getAttribute("windowtype") === BROWSER_WINDOW) {
      this.load(win);
    }
  }

  load(win) {
    if (win.gZenPrTabs) {
      return;
    }
    try {
      Services.scriptloader.loadSubScript(this.entry, win);
    } catch (e) {
      console.error("zen-pr-tabs: failed to load into a window", e);
    }
  }

  getAPI() {
    return { zenPrTabs: {} };
  }
};
