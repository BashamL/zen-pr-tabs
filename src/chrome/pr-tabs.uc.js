/* Zen PR Tabs: GitHub pull request status on tabs, and the PR's related pages
 * opened as its children.
 *
 * Entry point, loaded into every browser window by the add-on
 * (experiment/parent.js) or by the Sine mod manager (theme.json). It loads the
 * parts below into a private scope, starts once Zen is ready, adds
 * pr-tabs.css, and exposes window.gZenPrTabs; stop() undoes all of it.
 *
 *   pr-tabs/github.js      PR URLs, prefs, and reading PRs through gh or a token
 *   pr-tabs/badge.js       the state icon and check dot on a tab
 *   pr-tabs/tree.js        opening and closing a PR's related tabs
 *   pr-tabs/controller.js  tab events, polling, the context menu
 */
"use strict";

(function () {
  if (window.gZenPrTabs) {
    return;
  }
  const scriptURL = Components.stack.filename;
  const sibling = path => {
    const url = new URL(path, scriptURL);
    url.search = new URL(scriptURL).search;
    return url.href;
  };
  const scope = {};
  for (const part of ["github", "badge", "tree", "controller"]) {
    Services.scriptloader.loadSubScriptWithOptions(sibling(`pr-tabs/${part}.js`), { target: scope, ignoreCache: true });
  }
  const styleURL = sibling("pr-tabs.css");
  const app = new scope.PrTabs();
  let state = "starting";

  Object.assign(app, {
    scriptURL,
    stop() {
      if (state === "running") {
        app.uninit();
        window.windowUtils.removeSheetUsingURIString(styleURL, window.windowUtils.AUTHOR_SHEET);
      }
      state = "stopped";
      if (window.gZenPrTabs === app) {
        delete window.gZenPrTabs;
      }
    },
  });
  window.gZenPrTabs = app;
  window.addUnloadListener?.(() => app.stop());

  (async () => {
    await window.gZenStartup?.promiseInitialized;
    if (state !== "starting" || window.closed) {
      return;
    }
    window.windowUtils.loadSheetUsingURIString(styleURL, window.windowUtils.AUTHOR_SHEET);
    state = "running";
    app.init();
  })().catch(e => console.error("zen-pr-tabs: failed to start", e));
})();
