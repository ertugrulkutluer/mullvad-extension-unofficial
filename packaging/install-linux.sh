#!/bin/sh
# Installs the helper for your user only. No root needed.
set -eu
base="@BASE@"
case "$(uname -m)" in
  x86_64|amd64) arch=x86_64 ;;
  aarch64|arm64) arch=aarch64 ;;
  *) echo "This computer's processor ($(uname -m)) isn't supported." >&2; exit 1 ;;
esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL "$base/mullvad-helper-linux-$arch" -o "$tmp/helper"
chmod +x "$tmp/helper"
"$tmp/helper" install
