#!/bin/zsh
# Write the LaunchAgent plist with plutil (claude-scheduler-3xc.14).
#
# usage: write-plist.sh <plist> <label> <node> <tool_dir> <data_dir>
#
# install.sh used to interpolate these paths into a heredoc of XML, so a tool
# dir containing & or < produced an invalid plist and launchd refused it. Every
# value here reaches plutil as its own argv entry, never as markup. The file is
# built beside the target and moved into place only after it lints, so a
# failure never leaves a half-written agent behind.
set -eu
[ $# -eq 5 ] || { echo "usage: $0 <plist> <label> <node> <tool_dir> <data_dir>" >&2; exit 2; }
PLIST="$1" LABEL="$2" NODE="$3" TOOL_DIR="$4" DATA="$5"

TMP="$(mktemp "${PLIST}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

plutil -create xml1 "$TMP"
plutil -insert Label -string "$LABEL" "$TMP"
plutil -insert ProgramArguments -array "$TMP"
plutil -insert ProgramArguments -string "$NODE" -append "$TMP"
plutil -insert ProgramArguments -string "$TOOL_DIR/server.js" -append "$TMP"
plutil -insert WorkingDirectory -string "$TOOL_DIR" "$TMP"
plutil -insert RunAtLoad -bool true "$TMP"
plutil -insert KeepAlive -bool true "$TMP"
plutil -insert StandardOutPath -string "$DATA/daemon.log" "$TMP"
plutil -insert StandardErrorPath -string "$DATA/daemon.log" "$TMP"
# 63 = 0o077: everything the daemon creates is owner-only (claude-scheduler-3xc.8).
plutil -insert Umask -integer 63 "$TMP"
plutil -lint -s "$TMP"

chmod 0644 "$TMP"
mv -f "$TMP" "$PLIST"
trap - EXIT
