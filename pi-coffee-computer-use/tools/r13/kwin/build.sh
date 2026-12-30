#!/usr/bin/env bash
# Local Debian 13.6 amd64 build, no installs and no connection to KWin.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin LC_ALL=C
here="$(cd -- "$(dirname -- "$0")" && pwd -P)"
[[ $# == 2 ]] || { echo "usage: build.sh INPUT NEW_OUTPUT" >&2; exit 2; }
[[ $(dpkg --print-architecture) == amd64 ]] || { echo "Unsupported CPU" >&2; exit 3; }
[[ $EUID -ne 0 ]] || { echo "Run in an unprivileged, private build directory" >&2; exit 3; }
input="$(cd -- "$1" && pwd -P)"
while read -r package version;do
  installed="$(dpkg-query -W -f='${Version}' "$package")"
  [[ $installed == "$version" ]] || { echo "KWin ABI mismatch in $package" >&2; exit 4; }
done < "$here/abi.lock"
mkdir -- "$2"
cd -- "$2"
mkdir headers
while read -r sha location; do
  deb="$input/packages/${location##*/}"
  [[ -f $deb && ! -L $deb && "$(sha256sum <"$deb" |cut -d' ' -f1)" == "$sha" ]] || { echo "Header package mismatch" >&2; exit 5; }
  dpkg-deb -x "$deb" headers
done < "$here/trixie.lock"
cp -- "$input/pinned/kwin_target_helper."{cpp,json} .
sha256sum -c "$here/source.lock"
# The source checksum covers the unmodified, pinned Cua input. Add the
# local, read-only private session method before running Qt's moc.
{
  cat "$here/private_includes.inc"
  awk -v extra="$here/private_frame.inc" '
      /^    Q_SCRIPTABLE QString GetWindows\(\)/ {
        while ((getline line < extra) > 0) print line
        at++
      }
      { print }
      END { if (at != 1) exit 1 }' kwin_target_helper.cpp
} > private.cpp
grep -q 'Q_SCRIPTABLE QString CoffeeWindowPng' private.cpp
mv private.cpp kwin_target_helper.cpp

inc="$PWD/headers/usr/include"
flags=(-DNDEBUG -DQT_NO_DEBUG -DQT_CORE_LIB -DQT_GUI_LIB -DQT_WIDGETS_LIB -DQT_DBUS_LIB "-I$PWD")
for dir in "$inc" "$inc"/{kwin,KF6,KDecoration3,PlasmaActivities,libdrm,libevdev-1.0,x86_64-linux-gnu,x86_64-linux-gnu/qt6} "$inc"/KF6/K* "$inc"/x86_64-linux-gnu/qt6/Qt*;do
  flags+=("-I$dir")
done
headers/usr/lib/qt6/libexec/moc "${flags[@]}" kwin_target_helper.cpp -o kwin_target_helper.moc
out=cua_kwin_target_helper.so
g++ -std=c++20 -O2 -fPIC -fvisibility=hidden -fvisibility-inlines-hidden "${flags[@]}" \
  -shared -Wl,-z,defs,-z,now,-z,relro -o "$out" kwin_target_helper.cpp \
  /usr/lib/x86_64-linux-gnu/lib{kwin,KF6CoreAddons,KF6ConfigCore,Qt6DBus,Qt6Widgets,Qt6Gui,Qt6Core}.so.6
chmod 500 "$out"
cp -- "$here/"{LICENSE.cua,abi.lock} .
sha256sum "$out" LICENSE.cua abi.lock > SHA256SUMS
cat SHA256SUMS
