#!/usr/bin/env bash
# Runs tests/run.js in a throwaway Zen with the add-on loaded from src/.
# GitHub is stubbed and `gh` is tests/fake-gh, so no login is needed. Pages
# the tests open load from the network when there is one; nothing depends on
# what they show.
#
#   tools/test.sh                  every test
#   tools/test.sh "tree"           tests whose name contains "tree"
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
export ZPR_DEV_PROFILE="$WORK/profile"
export MARIONETTE_PORT="${MARIONETTE_PORT:-2831}"
export ZPR_FAKE_GH_LOG="$WORK/gh-calls"

"$ROOT/tools/dev.sh" --fresh &
ZEN=$!
cleanup() {
  kill "$ZEN" 2>/dev/null || true
  wait "$ZEN" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

for _ in $(seq 1 60); do
  if (echo >/dev/tcp/127.0.0.1/"$MARIONETTE_PORT") 2>/dev/null; then break; fi
  sleep 1
done

{
  printf 'const FAKE_GH = %s;\nconst FAKE_GH_LOG = %s;\nconst ONLY = %s;\n' \
    "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$ROOT/tests/fake-gh")" \
    "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$ZPR_FAKE_GH_LOG")" \
    "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "${1:-}")"
  cat "$ROOT/tests/run.js"
} >"$WORK/run.js"

python3 "$ROOT/tools/marionette.py" evalf "$WORK/run.js" >"$WORK/result.json"
python3 - "$WORK/result.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
if isinstance(r, dict) and "__error" in r:
    print(r["__error"]); sys.exit(1)
for t in r["tests"]:
    print(("ok   " if t["ok"] else "FAIL ") + t["name"] + ("" if t["ok"] else "\n     " + t["error"].replace("\n", "\n     ")))
failed = sum(not t["ok"] for t in r["tests"])
print(f"\n{len(r['tests']) - failed} passed, {failed} failed")
sys.exit(1 if failed else 0)
PY
