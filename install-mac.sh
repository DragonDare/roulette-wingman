#!/bin/bash
# Gender Filter for Chrome on a Mac: installs it and keeps it up to date. In Terminal:
#   curl -fsSL https://raw.githubusercontent.com/DragonDare/roulette-wingman/main/install-mac.sh | bash
# Everything goes into ~/GenderFilter. No account, no password, no admin rights.
# Stop the updates:  bash ~/GenderFilter/update.sh --uninstall
set -euo pipefail
BASE="${GF_BASE:-https://raw.githubusercontent.com/DragonDare/roulette-wingman/main}"
DIR="${GF_DIR:-$HOME/GenderFilter}"
LABEL="com.genderfilter.update"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

mkdir -p "$DIR"
echo "Downloading the Gender Filter (about 120 MB, a few minutes)..."
curl -fsSL "$BASE/update.sh" -o "$DIR/update.sh"
GF_VERBOSE=1 bash "$DIR/update.sh" < /dev/null # (this script itself comes in on stdin)

mkdir -p "$HOME/Library/LaunchAgents"
cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$DIR/update.sh</string></array>
  <key>StartInterval</key><integer>600</integer>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$DIR/update.log</string>
  <key>StandardErrorPath</key><string>$DIR/update.log</string>
</dict></plist>
PL
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# (installed before: macOS needs a moment to let go of the old one, and says "Input/output error" until then)
ON=""
for wait in 0 1 2 4; do
  sleep "$wait"
  if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then ON=1; break; fi
done
if [[ -n "$ON" ]]; then echo "Downloaded, and it will update itself from now on."
else echo "Downloaded. The automatic updates could not be turned on: run the same line again later, or get updates by hand with  bash $DIR/update.sh"; fi

cat <<DONE

One last step in Chrome:
  1. Open  chrome://extensions
  2. Turn on "Developer mode" (top right)
  3. Click "Load unpacked" and choose this folder:  $DIR/extension
     (in the file window press Cmd+Shift+G, paste the path, press Enter)
  4. Open or reload chatroulette.com
DONE
open -R "$DIR/extension" 2>/dev/null || true
