#!/usr/bin/env bash
set -euo pipefail

REPO="${MTALK_RELEASE_REPO:-markwai/mTalk}"
TAG="${MTALK_RELEASE_TAG:-latest}"
ARCH="${MTALK_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|x64) ARCH="x64" ;;
  *) echo "Unsupported macOS arch: $ARCH" >&2; exit 1 ;;
esac

ARCHIVE_NAME="mTalk-darwin-${ARCH}.tar.gz"
if [ "$TAG" = "latest" ]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Downloading ${ARCHIVE_NAME} from ${REPO} (${TAG})..."
curl -fsSL "${BASE_URL}/${ARCHIVE_NAME}" -o "${TMP_DIR}/${ARCHIVE_NAME}"
curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"

EXPECTED="$(grep " ${ARCHIVE_NAME}$" "${TMP_DIR}/SHA256SUMS" | awk '{print $1}')"
ACTUAL="$(shasum -a 256 "${TMP_DIR}/${ARCHIVE_NAME}" | awk '{print $1}')"
if [ -z "$EXPECTED" ] || [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "Checksum verification failed for ${ARCHIVE_NAME}!" >&2
  exit 1
fi
echo "==> Checksum verified ($ACTUAL)."

tar -xzf "${TMP_DIR}/${ARCHIVE_NAME}" -C "${TMP_DIR}"
EXTRACTED_APP="${TMP_DIR}/mTalk.app"
if [ ! -d "$EXTRACTED_APP" ]; then
  echo "Expected mTalk.app inside ${ARCHIVE_NAME}" >&2
  exit 1
fi

UPDATE_TMP_DIR="$TMP_DIR"
SOURCE_APP="$EXTRACTED_APP"
APP_PATH=/Applications/mTalk.app
STAGE_DIR="$(mktemp -d /Applications/.mtalk-update.XXXXXX)"
STAGED_APP="$STAGE_DIR/mTalk.app"
OLD_APP="$STAGE_DIR/previous.app"
cleanup() {
  result=$?
  trap - EXIT
  if [ ! -e "$APP_PATH" ] && [ -d "$OLD_APP" ]; then
    mv "$OLD_APP" "$APP_PATH" || exit 1
  fi
  rm -rf "$STAGE_DIR"
  if [ -n "${UPDATE_TMP_DIR:-}" ]; then rm -rf "$UPDATE_TMP_DIR"; fi
  exit "$result"
}
trap cleanup EXIT
# Copy and clear quarantine before interrupting the running app.
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -cr "$STAGED_APP"
GUI_PID="$(lsappinfo info -only pid -app com.markwai.mtalk 2>/dev/null | sed -n 's/.*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' || true)"
WAS_RUNNING=0
case "$GUI_PID" in
  ''|*[!0-9]*|0) ;;
  *)
    WAS_RUNNING=1
    osascript -e 'tell application id "com.markwai.mtalk" to quit' >/dev/null 2>&1 || true
    i=0
    while kill -0 "$GUI_PID" 2>/dev/null && [ "$i" -lt 32 ]; do
      sleep 0.25
      i=$((i + 1))
    done
    if kill -0 "$GUI_PID" 2>/dev/null; then
      kill -KILL "$GUI_PID" 2>/dev/null || true
    fi
    ;;
esac
if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$OLD_APP"; fi
mv "$STAGED_APP" "$APP_PATH"
rm -rf "$OLD_APP"
SERVICE_RESTART_FAILED=0
SERVICE="gui/$(id -u)/com.markwai.mtalk.service"
if launchctl print "$SERVICE" >/dev/null 2>&1; then
  launchctl kickstart -k "$SERVICE" || SERVICE_RESTART_FAILED=1
fi
if [ "$WAS_RUNNING" -eq 1 ] || [ "${ALWAYS_REOPEN:-0}" -eq 1 ]; then
  env -u ELECTRON_RUN_AS_NODE open -a "$APP_PATH"
fi
if [ "$SERVICE_RESTART_FAILED" -ne 0 ]; then
  echo "mTalk updated, but the background service could not restart." >&2
  exit 1
fi
echo "==> Updated /Applications/mTalk.app successfully."
