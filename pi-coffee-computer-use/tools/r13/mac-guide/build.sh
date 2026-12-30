#!/bin/sh
# Build with the Mac SDK on a Mac only. No dependency fetch or user setting changes.
set -eu
umask 077
cd "$(dirname "$0")"
dest="${1:?provide a new absolute output directory}"
case "$dest" in /*) ;; *) exit 2;; esac
mkdir "$dest"
export TMPDIR="$dest"
app="$dest/PI Coffee Setup.app"
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/"
/usr/bin/plutil -lint "$app/Contents/Info.plist"
compile_guide() {
 /usr/bin/clang -Wall -Werror -fobjc-arc -fno-modules -mmacosx-version-min=14.0 "$@"
}
compile_guide -framework Foundation StateTests.m -o "$dest/test-state"
"$dest/test-state"
compile_guide -framework Cocoa -framework QuartzCore DragTests.m -o "$dest/test-drag"
"$dest/test-drag"
compile_guide -Os -arch arm64 -arch x86_64 -framework Cocoa -framework QuartzCore Guide.m -o "$app/Contents/MacOS/CoffeeSetup"
/usr/bin/codesign --force --sign - --timestamp=none "$app"
/usr/bin/codesign --verify --strict --deep "$app"
/usr/bin/lipo -archs "$app/Contents/MacOS/CoffeeSetup"
cd "$dest"
export COPYFILE_DISABLE=1
archive="PI-Coffee-Mac-Setup-0.11.2.tar.gz"
/usr/bin/tar --no-xattrs -czf "$archive" "PI Coffee Setup.app"
/usr/bin/shasum -a 256 "$archive" "PI Coffee Setup.app/Contents/MacOS/CoffeeSetup"
wc -c "$archive"
