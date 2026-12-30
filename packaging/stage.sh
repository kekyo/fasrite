#!/bin/bash
# Run inside the target distribution. Keep the unpatched binary for deb packages.
set -eu
cd /out
mkdir -p stage/licenses
objcopy --only-keep-debug fasrite fasrite.debug
strip -o stage/fasrite fasrite
ldd fasrite >dependencies
if grep -q 'not found' dependencies; then cat dependencies >&2; exit 1; fi
while read -r name arrow file rest; do
    [ "$arrow" = '=>' ] || continue
    case "$name" in
        libc.so.*|libm.so.*|libdl.so.*|libpthread.so.*|librt.so.*) continue ;;
    esac
    cp -L "$file" "stage/$name"
    owner=$(dpkg-query -S "$(readlink -f "$file")" | head -1 | cut -d: -f1)
    if [ -z "$owner" ]; then owner=$(dpkg-query -S "$file" | head -1 | cut -d: -f1); fi
    cp -L "/usr/share/doc/$owner/copyright" "stage/licenses/$owner"
done <dependencies
cp /usr/share/common-licenses/{Apache-2.0,GPL-3,LGPL-2.1} stage/licenses/
# Old-style RPATH also covers indirect dependencies, e.g. libxml2's libicu.
patchelf --force-rpath --set-rpath '$ORIGIN' stage/fasrite
readelf --version-info stage/fasrite stage/*.so.* | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1 >glibc
