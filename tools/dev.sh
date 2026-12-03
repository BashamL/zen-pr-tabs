#!/usr/bin/env bash
# Starts a throwaway Zen with the add-on loaded from src/ and Marionette on
# $MARIONETTE_PORT (default 2830). Set ZTT_SRC to a zen-tree-tabs src/ folder
# to load Zen Tree Tabs alongside it.
#
#   tools/dev.sh [--fresh]     --fresh wipes the dev profile first
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${ZPR_DEV_PROFILE:-${XDG_CACHE_HOME:-$HOME/.cache}/zen-pr-tabs-dev-profile}"
PORT="${MARIONETTE_PORT:-2830}"
id_of() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["browser_specific_settings"]["gecko"]["id"])' "$1/manifest.json"; }

if [[ "${1:-}" == "--fresh" ]]; then rm -rf "$PROFILE"; shift; fi
mkdir -p "$PROFILE/extensions"

cat > "$PROFILE/user.js" <<PREFS
user_pref("xpinstall.signatures.required", false);
user_pref("extensions.experiments.enabled", true);
user_pref("extensions.autoDisableScopes", 0);
user_pref("extensions.startupScanScopes", 15);
user_pref("marionette.port", $PORT);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("zen.welcome-screen.seen", true);
user_pref("devtools.chrome.enabled", true);
user_pref("browser.sessionstore.resume_from_crash", true);
user_pref("browser.startup.page", 3);
PREFS

# Proxy files: each add-on loads straight from its source folder.
printf '%s' "$ROOT/src" > "$PROFILE/extensions/$(id_of "$ROOT/src")"
if [[ -n "${ZTT_SRC:-}" ]]; then
  printf '%s' "$ZTT_SRC" > "$PROFILE/extensions/$(id_of "$ZTT_SRC")"
fi

if [[ -z "${ZEN_BIN:-}" ]]; then
  if command -v zen-browser >/dev/null; then
    ZEN_BIN=zen-browser
  elif [[ -x /Applications/Zen.app/Contents/MacOS/zen ]]; then
    ZEN_BIN=/Applications/Zen.app/Contents/MacOS/zen
  else
    echo "Zen not found: set ZEN_BIN to the Zen executable" >&2
    exit 1
  fi
fi

# Recent Gecko only lets Marionette run chrome scripts with this set.
export MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1
exec "$ZEN_BIN" --no-remote --profile "$PROFILE" --marionette -remote-allow-system-access -purgecaches "$@" \
  >"$PROFILE/stdout.log" 2>&1
