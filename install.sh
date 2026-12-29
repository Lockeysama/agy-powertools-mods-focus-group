#!/usr/bin/env bash
set -euo pipefail

PLUGIN_ID="agy-powertools-mods-focus-group"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_DIR="${HOME}/.gemini/config/plugins/${PLUGIN_ID}"

rm -rf "${TARGET_DIR}"
mkdir -p "${TARGET_DIR}"

cp "${SRC_DIR}/plugin.json" "${TARGET_DIR}/plugin.json"
cp "${SRC_DIR}/package.json" "${TARGET_DIR}/package.json"
cp "${SRC_DIR}/LICENSE" "${TARGET_DIR}/LICENSE"
cp "${SRC_DIR}/README.md" "${TARGET_DIR}/README.md"
cp "${SRC_DIR}/install.sh" "${TARGET_DIR}/install.sh"
cp "${SRC_DIR}/uninstall.sh" "${TARGET_DIR}/uninstall.sh"
chmod +x "${TARGET_DIR}/install.sh" "${TARGET_DIR}/uninstall.sh"

cp -R "${SRC_DIR}/lib" "${TARGET_DIR}/lib"
cp -R "${SRC_DIR}/sidecars" "${TARGET_DIR}/sidecars"

# Ensure no symlinks exist in the installed directory
if [ -n "$(find "${TARGET_DIR}" -type l)" ]; then
  echo "Error: symlinks detected in ${TARGET_DIR}" >&2
  exit 1
fi

echo "Installed ${PLUGIN_ID} to ${TARGET_DIR}"
