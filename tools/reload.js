// Dev only: reloads pr-tabs.uc.js and its stylesheet in every window.
//   tools/marionette.py evalf tools/reload.js
const wins = [...Services.wm.getEnumerator("navigator:browser")];
for (const w of wins) {
  const url = new URL(w.gZenPrTabs?.scriptURL ?? "chrome://zenprtabs/content/pr-tabs.uc.js");
  w.gZenPrTabs?.stop();
  url.search = `?dev-${Date.now()}`;
  Services.scriptloader.loadSubScript(url.href, w);
}
await new Promise(r => setTimeout(r, 500));
return `reloaded ${wins.filter(w => w.gZenPrTabs).length} window(s)`;
