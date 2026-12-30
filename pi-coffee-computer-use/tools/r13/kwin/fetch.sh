#!/usr/bin/env bash
# Download public immutable inputs on a networked staging machine.
# This script neither executes upstream code nor installs packages.
set -euo pipefail
umask 077
here="$(cd -- "$(dirname -- "$0")" && pwd -P)"
[[ $# == 1 ]] || { echo "usage: fetch.sh NEW_INPUT" >&2; exit 2; }
mkdir -- "$1"
cd -- "$1"
mkdir pinned packages
fetch(){
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 120 --retry 2 "$1" -o "$2"
}
src=https://raw.githubusercontent.com/trycua/cua/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/kwin-target-helper
while read -r sha file;do
  fetch "$src/$file" "pinned/$file"
done < "$here/source.lock"
(cd pinned && sha256sum -c "$here/source.lock")
while read -r sha location;do
  out="packages/${location##*/}"
  fetch "https://deb.debian.org/debian/$location" "$out" ||
    fetch "https://snapshot.debian.org/archive/debian/20260712T000000Z/$location" "$out"
  echo "$sha  $out" |sha256sum -c -
done < "$here/trixie.lock"
