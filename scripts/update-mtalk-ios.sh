#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MOBILE_DIR="$REPO_ROOT/apps/mobile"
BUNDLE_ID="com.markwai.mtalk"

if [ -f "$HOME/.config/vite-plus/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.config/vite-plus/env"
fi

if [ -f "$REPO_ROOT/.env.mtalk.local" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$REPO_ROOT/.env.mtalk.local"
  set +a
  if [ -n "${MTALK_GITHUB_CLIENT_ID:-}" ] && [ -z "${EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID:-}" ]; then
    export EXPO_PUBLIC_MTALK_GITHUB_CLIENT_ID="$MTALK_GITHUB_CLIENT_ID"
  fi
fi

if [ -d "/opt/homebrew/bin" ]; then
  export PATH="/opt/homebrew/bin:$PATH"
fi

CLEAN_PREBUILD="${MTALK_IOS_PREBUILD:-0}"
TESTFLIGHT="${MTALK_IOS_TESTFLIGHT:-0}"
DEVICE_QUERY="${MTALK_IOS_DEVICE:-}"

for arg in "$@"; do
  case "$arg" in
    --clean|--prebuild) CLEAN_PREBUILD=1 ;;
    --testflight) TESTFLIGHT=1 ;;
    *) DEVICE_QUERY="$arg" ;;
  esac
done

# Resolve Apple Developer Team ID from env or Keychain signing certificate.
TEAM_ID="${MTALK_IOS_TEAM_ID:-}"
if [ -z "$TEAM_ID" ]; then
  for cert_prefix in "Apple Development:" "Apple Distribution:"; do
    TEAM_ID="$(
      security find-certificate -c "$cert_prefix" -p 2>/dev/null \
        | openssl x509 -noout -subject 2>/dev/null \
        | sed -n 's/.*OU=\([^,\/]*\).*/\1/p' \
        | head -n 1 \
        | tr -d '[:space:]'
    )"
    if [ -n "$TEAM_ID" ]; then
      break
    fi
  done
fi

if [ -z "$TEAM_ID" ]; then
  echo "Could not detect an Apple Developer Team ID from Keychain." >&2
  echo "Sign in to Xcode with your Apple Developer account or set MTALK_IOS_TEAM_ID=<TEAM_ID>." >&2
  exit 1
fi

TMP_FILES=()
cleanup() {
  if [ "${#TMP_FILES[@]}" -gt 0 ]; then
    rm -rf "${TMP_FILES[@]}"
  fi
}
trap cleanup EXIT

DEVICE_UDID=""
DEVICE_NAME=""
DEVICE_TRANSPORT=""

if [ "$TESTFLIGHT" = "1" ]; then
  echo "==> Target: TestFlight (internal), Team: $TEAM_ID"
else
  # Resolve target physical iOS device via devicectl JSON output.
  DEVICE_JSON="$(mktemp)"
  TMP_FILES+=("$DEVICE_JSON")
  xcrun devicectl list devices --json-output "$DEVICE_JSON" >/dev/null

  DEVICE_INFO="$(
    python3 - "$DEVICE_JSON" "$DEVICE_QUERY" <<'PY'
import json, sys

data = json.load(open(sys.argv[1]))
query = sys.argv[2].strip().lower()

physical = []
for d in data.get("result", {}).get("devices", []):
    hw = d.get("hardwareProperties", {})
    conn = d.get("connectionProperties", {})
    dp = d.get("deviceProperties", {})
    if hw.get("reality") != "physical" or hw.get("platform") != "iOS":
        continue
    if conn.get("pairingState") != "paired":
        continue
    udid = hw.get("udid") or ""
    if not udid:
        continue
    physical.append({
        "name": dp.get("name") or udid,
        "udid": udid,
        "connected": conn.get("tunnelState") in ("connected", "available"),
        "transport": conn.get("transportType") or "unknown",
    })

if not physical:
    sys.stderr.write("No paired physical iOS devices found. Connect your iPhone/iPad and unlock it.\n")
    sys.exit(1)

if query:
    matches = [
        d for d in physical
        if query == d["udid"].lower() or query in d["name"].lower()
    ]
    if len(matches) == 1:
        chosen = matches[0]
    elif len(matches) == 0:
        sys.stderr.write(f"No physical iOS device matching '{sys.argv[2]}'. Available:\n")
        for d in physical:
            sys.stderr.write(f"  - {d['name']} ({d['udid']})\n")
        sys.exit(1)
    else:
        sys.stderr.write(f"Multiple physical iOS devices match '{sys.argv[2]}'. Pass an exact UDID:\n")
        for d in matches:
            sys.stderr.write(f"  - {d['name']} ({d['udid']})\n")
        sys.exit(1)
else:
    connected = [d for d in physical if d["connected"]]
    pool = connected if connected else physical
    if len(pool) == 1:
        chosen = pool[0]
    else:
        sys.stderr.write("Multiple physical iOS devices found. Specify one via MTALK_IOS_DEVICE=<name-or-udid>:\n")
        for d in pool:
            sys.stderr.write(f"  - {d['name']} ({d['udid']}, {d['transport']})\n")
        sys.exit(1)

print(f"{chosen['udid']}\t{chosen['name']}\t{chosen['transport']}")
PY
  )"

  IFS=$'\t' read -r DEVICE_UDID DEVICE_NAME DEVICE_TRANSPORT <<<"$DEVICE_INFO"
  echo "==> Target iOS device: $DEVICE_NAME ($DEVICE_UDID via $DEVICE_TRANSPORT), Team: $TEAM_ID"
fi

# EXConstants regenerates app.config during every Xcode build, including incremental builds.
export MTALK_MOBILE_COMMIT="$(git -C "$REPO_ROOT" rev-parse HEAD)"
export MTALK_MOBILE_BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

BUILD_STATE_FILE="${MTALK_IOS_BUILD_STATE_FILE:-$HOME/.mtalk/ios-build-number}"
if [[ "$BUILD_STATE_FILE" != /* ]]; then
  BUILD_STATE_FILE="$REPO_ROOT/$BUILD_STATE_FILE"
fi

cd "$MOBILE_DIR"

PREBUILD_BUILD_NUMBER=""
if [ "$TESTFLIGHT" = "1" ] && [ -f "$MOBILE_DIR/ios/mTalk/Info.plist" ]; then
  PREBUILD_BUILD_NUMBER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$MOBILE_DIR/ios/mTalk/Info.plist" 2>/dev/null || true)"
fi

if [ "$CLEAN_PREBUILD" = "1" ] || [ ! -d "$MOBILE_DIR/ios/mTalk.xcworkspace" ]; then
  if ! command -v pod >/dev/null 2>&1; then
    echo "CocoaPods ('pod') not found on PATH. Install with: brew install cocoapods" >&2
    exit 1
  fi
  echo "==> Running Expo iOS prebuild + CocoaPods..."
  APP_VARIANT=production EXPO_NO_GIT_STATUS=1 npx expo prebuild --clean --platform ios
fi

# Ensure Automatic signing, Team ID, and extension SKIP_INSTALL on all mTalk targets (idempotent).
python3 - "$MOBILE_DIR/ios/mTalk.xcodeproj/project.pbxproj" "$TEAM_ID" <<'PY'
import re, sys

pbx_path, team_id = sys.argv[1], sys.argv[2]
text = open(pbx_path).read()

def patch_block(match: re.Match[str]) -> str:
    block = match.group(0)
    if "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk" not in block:
        return block
    if "DEVELOPMENT_TEAM =" in block:
        block = re.sub(r"DEVELOPMENT_TEAM = [^;]+;", f"DEVELOPMENT_TEAM = {team_id};", block)
    else:
        block = block.replace(
            "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            f"DEVELOPMENT_TEAM = {team_id};\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            1,
        )
    if "CODE_SIGN_STYLE =" not in block:
        block = block.replace(
            "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            "CODE_SIGN_STYLE = Automatic;\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk",
            1,
        )
    if "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk." in block and "SKIP_INSTALL =" not in block:
        block = block.replace(
            "PRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk.",
            "SKIP_INSTALL = YES;\n\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = com.markwai.mtalk.",
            1,
        )
    return block

updated = re.sub(r"buildSettings = \{[^}]*\};", patch_block, text, flags=re.S)
open(pbx_path, "w").write(updated)
PY

if [ "$TESTFLIGHT" = "1" ]; then
  XCODE_AUTH_ARGS=()
  if [ -n "${MTALK_ASC_KEY_ID:-}" ] || [ -n "${MTALK_ASC_ISSUER_ID:-}" ] || [ -n "${MTALK_ASC_KEY_PATH:-}" ]; then
    ASC_KEY_ID="${MTALK_ASC_KEY_ID:-}"
    ASC_ISSUER_ID="${MTALK_ASC_ISSUER_ID:-}"
    ASC_KEY_PATH="${MTALK_ASC_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8}"
    if [ -z "$ASC_KEY_ID" ] || [ -z "$ASC_ISSUER_ID" ] || [ ! -f "$ASC_KEY_PATH" ]; then
      echo "Incomplete App Store Connect API key config." >&2
      echo "Set MTALK_ASC_KEY_ID, MTALK_ASC_ISSUER_ID, and ensure $ASC_KEY_PATH exists (or set MTALK_ASC_KEY_PATH)." >&2
      exit 1
    fi
    XCODE_AUTH_ARGS=(
      -authenticationKeyPath "$ASC_KEY_PATH"
      -authenticationKeyID "$ASC_KEY_ID"
      -authenticationKeyIssuerID "$ASC_ISSUER_ID"
    )
  fi

  APP_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$MOBILE_DIR/ios/mTalk/Info.plist" 2>/dev/null || echo "0.0.1")"

  BUILD_NUMBER_ARGS=(--state "$BUILD_STATE_FILE" --current "$PREBUILD_BUILD_NUMBER")
  if [ -n "${MTALK_IOS_BUILD_NUMBER:-}" ]; then
    BUILD_NUMBER_ARGS+=(--override "$MTALK_IOS_BUILD_NUMBER")
  fi
  BUILD_NUMBER="$(python3 "$REPO_ROOT/scripts/mtalk/next-ios-build-number.py" "${BUILD_NUMBER_ARGS[@]}")"

  for plist in \
    "$MOBILE_DIR/ios/mTalk/Info.plist" \
    "$MOBILE_DIR/ios/ExpoWidgetsTarget/Info.plist"
  do
    if [ -f "$plist" ]; then
      /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $APP_VERSION" "$plist"
      /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $BUILD_NUMBER" "$plist"
    fi
  done

  ARCHIVE_PATH="$MOBILE_DIR/ios/build/mTalk.xcarchive"
  rm -rf "$ARCHIVE_PATH"

  echo "==> Archiving mTalk iOS Release v$APP_VERSION ($BUILD_NUMBER) @ ${MTALK_MOBILE_COMMIT:0:10}..."
  APP_VARIANT=production xcodebuild \
    -workspace "$MOBILE_DIR/ios/mTalk.xcworkspace" \
    -scheme mTalk \
    -configuration Release \
    -destination "generic/platform=iOS" \
    -derivedDataPath "$MOBILE_DIR/ios/build" \
    -archivePath "$ARCHIVE_PATH" \
    -allowProvisioningUpdates \
    ${XCODE_AUTH_ARGS[@]+"${XCODE_AUTH_ARGS[@]}"} \
    MARKETING_VERSION="$APP_VERSION" \
    CURRENT_PROJECT_VERSION="$BUILD_NUMBER" \
    archive

  ARCHIVED_APP="$ARCHIVE_PATH/Products/Applications/mTalk.app"
  if [ ! -d "$ARCHIVED_APP" ]; then
    echo "Expected archived app at $ARCHIVED_APP" >&2
    exit 1
  fi

  node "$REPO_ROOT/scripts/mtalk/mobile-build-info.ts" --verify "$ARCHIVED_APP/EXConstants.bundle/app.config"

  EXPORT_DIR="$(mktemp -d /tmp/mtalk-export.XXXXXX)"
  EXPORT_OPTIONS_PLIST="$EXPORT_DIR/ExportOptions.plist"
  TMP_FILES+=("$EXPORT_DIR")

  cat >"$EXPORT_OPTIONS_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>upload</string>
  <key>teamID</key>
  <string>$TEAM_ID</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>uploadSymbols</key>
  <true/>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
  <key>testFlightInternalTestingOnly</key>
  <true/>
</dict>
</plist>
EOF

  echo "==> Uploading mTalk v$APP_VERSION ($BUILD_NUMBER) to TestFlight..."
  xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportOptionsPlist "$EXPORT_OPTIONS_PLIST" \
    -exportPath "$EXPORT_DIR" \
    -allowProvisioningUpdates \
    ${XCODE_AUTH_ARGS[@]+"${XCODE_AUTH_ARGS[@]}"}

  echo "==> Uploaded mTalk v$APP_VERSION ($BUILD_NUMBER) @ ${MTALK_MOBILE_COMMIT:0:10} to TestFlight."
  echo "==> Apple typically finishes processing in 2-5 minutes and notifies TestFlight automatically."
  exit 0
fi

echo "==> Building signed mTalk iOS Release app..."
APP_VARIANT=production xcodebuild \
  -workspace "$MOBILE_DIR/ios/mTalk.xcworkspace" \
  -scheme mTalk \
  -configuration Release \
  -destination "generic/platform=iOS" \
  -derivedDataPath "$MOBILE_DIR/ios/build" \
  -allowProvisioningUpdates \
  build

BUILT_APP="$MOBILE_DIR/ios/build/Build/Products/Release-iphoneos/mTalk.app"
if [ ! -d "$BUILT_APP" ]; then
  echo "Expected built app at $BUILT_APP" >&2
  exit 1
fi

node "$REPO_ROOT/scripts/mtalk/mobile-build-info.ts" --verify "$BUILT_APP/EXConstants.bundle/app.config"

echo "==> Installing mTalk onto $DEVICE_NAME..."
xcrun devicectl device install app --device "$DEVICE_UDID" "$BUILT_APP"

if [ "${MTALK_RELAUNCH:-1}" = "1" ]; then
  echo "==> Launching mTalk on $DEVICE_NAME..."
  if ! xcrun devicectl device process launch --device "$DEVICE_UDID" "$BUNDLE_ID"; then
    echo "==> Installed cleanly; unlock $DEVICE_NAME and open mTalk."
  fi
fi

echo "==> Updated mTalk on $DEVICE_NAME successfully."
