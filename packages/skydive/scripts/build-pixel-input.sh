#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ "$(uname -s)" != Darwin ]; then
  echo "Skydive native input requires macOS." >&2
  exit 1
fi
headers="${NODE_INCLUDE_DIR:-$(node -p "require('path').resolve(process.execPath,'../../include/node')")}"
if [ ! -f "$headers/node_api.h" ]; then
  echo "Set NODE_INCLUDE_DIR to the directory containing node_api.h." >&2
  exit 1
fi
mkdir -p dist
clang++ -std=c++17 -bundle -undefined dynamic_lookup -I"$headers" \
  -framework ApplicationServices native/pixel-input.cc -o dist/pixel-input.node
