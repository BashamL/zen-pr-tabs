#!/usr/bin/env bash
# Packages src/ into dist/zen-pr-tabs-<version>.xpi.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
version() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$1"; }
VERSION="$(version "$ROOT/src/manifest.json")"
if [[ "$VERSION" != "$(version "$ROOT/theme.json")" ]]; then
  echo "version mismatch: src/manifest.json and theme.json differ" >&2
  exit 1
fi
OUT="$ROOT/dist/zen-pr-tabs-$VERSION.xpi"
mkdir -p "$ROOT/dist"
rm -f "$OUT"
(cd "$ROOT/src" && zip -qr -X "$OUT" .)
echo "$OUT"
