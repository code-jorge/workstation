#!/bin/bash
# Builds Workstation and replaces the copy in /Applications (npm run update-app).
# The build runs first, so a failed build leaves the installed app untouched.
# If the installed app is running it is quit, replaced and started again.
set -euo pipefail

cd "$(dirname "$0")/.."

BUILT="dist/mac-arm64/Workstation.app"
INSTALLED="/Applications/Workstation.app"
BINARY="$INSTALLED/Contents/MacOS/Workstation"

npm run dist

if [ ! -d "$BUILT" ]; then
  echo "update-app: the build did not produce $BUILT" >&2
  exit 1
fi

was_running=0
if pgrep -f "$BINARY" >/dev/null; then
  was_running=1
  echo "update-app: quitting the running Workstation"
  osascript -e 'tell application id "local.jorge.workstation" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do
    pgrep -f "$BINARY" >/dev/null || break
    sleep 0.25
  done
  if pgrep -f "$BINARY" >/dev/null; then
    echo "update-app: Workstation is still running; quit it (Cmd+Q) and run this again" >&2
    exit 1
  fi
fi

# Copy next to the old app first, then swap, so /Applications never holds half an app.
rm -rf "$INSTALLED.new"
ditto "$BUILT" "$INSTALLED.new"
rm -rf "$INSTALLED"
mv "$INSTALLED.new" "$INSTALLED"
echo "update-app: installed $INSTALLED"

if [ "$was_running" = 1 ]; then
  open "$INSTALLED"
fi
