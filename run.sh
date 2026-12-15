#!/usr/bin/env bash
# Electron must not be in Node mode: this environment exports ELECTRON_RUN_AS_NODE=1.
cd "$(dirname "$0")"
exec env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron . "$@"
