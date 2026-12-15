#!/bin/sh
# Builds every download into dist/. Needs macOS for the .pkg, plus Go.
set -eu
cd "$(dirname "$0")"
version=$(node -p "require('./extension/manifest.json').version")
export GOPROXY="https://proxy.golang.org,direct" CGO_ENABLED=0
rm -rf dist && mkdir dist
dist="$PWD/dist"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

build() { (cd helper && GOOS=$1 GOARCH=$2 go build -trimpath -buildvcs=false -ldflags "-s -w" -o "$3" .); }
build windows amd64 "$dist/mullvad-helper-windows.exe"
build linux amd64 "$dist/mullvad-helper-linux-x86_64"
build linux arm64 "$dist/mullvad-helper-linux-aarch64"
sed "s#@BASE@#https://github.com/ertugrulkutluer/mullvad-extension-unofficial/releases/download/v$version#" packaging/install-linux.sh > dist/install-linux.sh

mkdir "$work/scripts"
build darwin amd64 "$work/amd64"
build darwin arm64 "$work/arm64"
lipo -create "$work/amd64" "$work/arm64" -output "$work/scripts/helper"
cp packaging/postinstall "$work/scripts/"
pkgbuild --quiet --nopayload --scripts "$work/scripts" --identifier com.github.ertugrulkutluer.mullvad-unofficial --version "$version" "$work/helper.pkg"
productbuild --quiet --distribution packaging/distribution.xml --package-path "$work" "$dist/mullvad-helper-mac.pkg"

# "key" fixes the ID when the folder is loaded by hand. The store refuses it and assigns its own ID.
cp -R extension "$work/extension"
(cd "$work/extension" && zip -qr "$dist/extension.zip" . -x '.*')
node -e 'const fs=require("fs"),f=process.argv[1],m=JSON.parse(fs.readFileSync(f));delete m.key;fs.writeFileSync(f,JSON.stringify(m,null,2))' "$work/extension/manifest.json"
mkdir -p "$dist/store" && (cd "$work/extension" && zip -qr "$dist/store/extension-store.zip" . -x '.*')
ls -l dist
