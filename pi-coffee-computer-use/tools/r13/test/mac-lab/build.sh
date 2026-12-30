#!/bin/sh
# Offline native fixture. No package downloads or installation.
set -eu
umask 077
cd "$(dirname "$0")"
output="${1:?supply a new absolute output directory}"
case "$output" in /*) ;; *) exit 2;; esac
mkdir "$output"
export TMPDIR="$output"
app="$output/CoffeeLab.app"
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/Info.plist"
/usr/bin/plutil -lint "$app/Contents/Info.plist"
/usr/bin/clang -fobjc-arc -fno-modules -Wall -Werror -Os -mmacosx-version-min=14.0 \
   -framework Cocoa CoffeeLab.m -o "$app/Contents/MacOS/CoffeeLab"
/usr/bin/codesign --sign - --force --timestamp=none "$app"
/usr/bin/codesign --verify --strict --deep "$app"
