#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist
clang++ -std=c++17 -bundle -undefined dynamic_lookup -I"$(node -p "require('path').resolve(process.execPath,'../../include/node')")" \
  -framework ApplicationServices desktop/build/pixel-input.cc -o dist/pixel-input.node
