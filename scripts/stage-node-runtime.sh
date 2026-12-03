#!/usr/bin/env bash
set -euo pipefail

scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
target=$(realpath -m "${1:?Node runtime directory}")
cache=$(realpath -m "${2:?Pinned package cache directory}")
mkdir -p -- "$target/lib" "$target/licenses" "$cache"
temporary=$(mktemp -d "$cache/extract.XXXXXXXX")
[[ "$temporary" == "$cache"/extract.* ]]
trap 'find "$temporary" -depth -delete' EXIT

while read -r digest path; do
  archive="$cache/${path##*/}"
  if [[ ! -f "$archive" ]]; then
    download="$temporary/${path##*/}.part"
    if ! curl -fSsL --retry 2 --connect-timeout 10 --max-time 60 \
      "https://archive.ubuntu.com/ubuntu/$path" -o "$download"; then
      curl -fSsL --retry 2 --connect-timeout 10 --max-time 60 \
        "https://snapshot.ubuntu.com/ubuntu/20261203T120000Z/$path" -o "$download"
    fi
    printf '%s  %s\n' "$digest" "$download" | sha256sum -c --strict
    mv -- "$download" "$archive"
  fi
  printf '%s  %s\n' "$digest" "$archive" | sha256sum -c --strict
  dpkg-deb --extract "$archive" "$temporary"
done < "$scripts/node-runtime-packages.sha256"

libraries="$temporary/usr/lib/x86_64-linux-gnu"
for library in ld-linux-x86-64.so.2 libc.so.6 libdl.so.2 libm.so.6 libpthread.so.0 \
  libresolv.so.2 librt.so.1 libgcc_s.so.1 libstdc++.so.6; do
  cp -L --preserve=mode -- "$libraries/$library" "$target/lib/$library"
done
for package in libc6 libstdc++6 libgcc-s1; do
  cp -L -- "$temporary/usr/share/doc/$package/copyright" "$target/licenses/$package.copyright"
done
cp -- /usr/share/common-licenses/{GPL-2,GPL-3,LGPL-2.1} "$target/licenses/"
cp -- "$scripts/node-runtime-packages.sha256" "$target/licenses/"
