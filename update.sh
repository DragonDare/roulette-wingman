#!/bin/bash
# Gender Filter updater (Mac): downloads the files that changed, checks them, puts them in place.
# Installed by install-mac.sh, which runs it every 10 minutes. Works with the tools every Mac has.
#   update.sh [--uninstall]
set -uo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

BASE="${GF_BASE:-https://raw.githubusercontent.com/DragonDare/roulette-wingman/main}"            # where the published files are
HOME_DIR="${GF_DIR:-$HOME/GenderFilter}" # Chrome loads the extension from $HOME_DIR/extension
EXT="$HOME_DIR/extension"
NEW="$HOME_DIR/.new"
LABEL="com.genderfilter.update"
say() { echo "$(date '+%F %T') $*"; }

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
  rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
  echo "Updates are off. To remove the extension: chrome://extensions -> Remove, then delete $HOME_DIR"
  exit 0
fi

sum() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }
get() { curl -fsSL --retry 2 --connect-timeout 15 "$BASE/$1" -o "$2"; }

mkdir -p "$EXT" "$NEW"
LIST="$NEW/files.txt"
get files.txt "$LIST" || { say "no connection, trying again later"; exit 1; }
if [[ -f "$HOME_DIR/files.txt" ]] && cmp -s "$LIST" "$HOME_DIR/files.txt"; then exit 0; fi # nothing new

# every line: <sha256> <path>; only plain paths inside the extension folder are accepted
if grep -qvE '^[0-9a-f]{64} [A-Za-z0-9_][A-Za-z0-9_./-]*$' "$LIST" || grep -qE '\.\.' "$LIST" || ! grep -q ' manifest.json$' "$LIST"; then
  say "the file list is damaged, trying again later"; exit 1
fi

# 1. download everything that differs, and check it, before touching the extension
changed=()
while read -r want path; do
  if [[ -f "$EXT/$path" && "$(sum "$EXT/$path")" == "$want" ]]; then continue; fi
  if [[ ! -f "$NEW/f/$path" || "$(sum "$NEW/f/$path")" != "$want" ]]; then
    mkdir -p "$(dirname "$NEW/f/$path")"
    [[ -t 1 || -n "${GF_VERBOSE:-}" ]] && echo "  downloading $path"
    get "extension/$path" "$NEW/f/$path" || { say "download of $path failed, trying again later"; exit 1; }
    if [[ "$(sum "$NEW/f/$path")" != "$want" ]]; then
      rm -f "$NEW/f/$path"; say "$path is not complete yet, trying again later"; exit 1
    fi
  fi
  changed+=("$path")
done < "$LIST"

# 2. put them in place; build.json last, because it tells the open Chatroulette tab to switch over
for path in ${changed[@]+"${changed[@]}"}; do
  [[ "$path" == build.json ]] && continue
  mkdir -p "$(dirname "$EXT/$path")"
  mv -f "$NEW/f/$path" "$EXT/$path"
done
[[ -f "$NEW/f/build.json" ]] && mv -f "$NEW/f/build.json" "$EXT/build.json"
# 3. files of the previous version that are gone in this one
if [[ -f "$HOME_DIR/files.txt" ]]; then
  while read -r _ path; do
    grep -qF " $path" "$LIST" || rm -f "$EXT/$path"
  done < "$HOME_DIR/files.txt"
fi
mv -f "$LIST" "$HOME_DIR/files.txt"
rm -rf "$NEW"
say "updated ${#changed[@]} files to build $(sed -n 's/.*"build":"\([^"]*\)".*/\1/p' "$EXT/build.json")"
