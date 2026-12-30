#!/usr/bin/env bash
# Assemble a self-contained, reviewable helper asset on the build machine.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin LC_ALL=C
[[ $# == 3 && $EUID -ne 0 ]] || { echo "usage: bundle.sh INPUT BUILD NEW_ASSET (non-root)" >&2; exit 2; }
here="$(cd -- "$(dirname -- "$0")" && pwd -P)"
input="$(cd -- "$1" && pwd -P)"
build="$(cd -- "$2" && pwd -P)"
(cd "$input/pinned" && sha256sum -c "$here/source.lock")
(cd "$build" && sha256sum -c SHA256SUMS)
mkdir -- "$3"
cd -- "$3"
mkdir -p kwin/effects/plugins source/pinned licenses
cp -- "$build/cua_kwin_target_helper.so" kwin/effects/plugins/
cp -- "$build/"kwin_target_helper.{cpp,json} source/
cp -- "$input/pinned/"kwin_target_helper.{cpp,json} source/pinned/
cp -- "$here/"{fetch.sh,build.sh,bundle.sh,source.lock,abi.lock,trixie.lock,private_includes.inc,private_frame.inc,README.md,LICENSE.cua} .
cp -- /usr/share/doc/libkwin6/copyright licenses/KWin.debian
cp -- /usr/share/common-licenses/GPL-{2,3} licenses/
find . -type f ! -name SHA256SUMS -print0 |sort -z |xargs -0 sha256sum > SHA256SUMS
sha256sum -c SHA256SUMS
