#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ID="agy-powertools-mods-focus-group"
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_ID}"
DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/${PLUGIN_ID}"

rm -rf "${TARGET_DIR}"
echo "Removed plugin directory: ${TARGET_DIR}"

if [ "${1:-}" = "--purge-data" ]; then
  rm -rf "${DATA_DIR}"
  echo "Removed plugin data directory: ${DATA_DIR}"
fi
