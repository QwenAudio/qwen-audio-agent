#!/bin/sh
set -eu
exec sh "$(dirname "$0")/../packages/skydive/scripts/build-pixel-input.sh"
