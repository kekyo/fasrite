#!/bin/bash
# Run inside the target distribution. Keep the unpatched binary for deb packages.
set -euo pipefail
triple=$1
cd /out
mkdir -p stage/licenses
"$triple-objcopy" --only-keep-debug fasrite fasrite.debug
"$triple-strip" -o stage/fasrite fasrite
loader=$(readelf -l fasrite | sed -n 's|.*interpreter: \(.*\)\]|\1|p')
"$loader" --list ./fasrite >dependencies
# Only the test runner needs a target loader and libc for QEMU. Neither goes
# into the portable directory or into any package.
mkdir -p sysroot/lib
cp -L "$loader" sysroot/lib/
if [[ $triple = aarch64-linux-gnu ]]; then
    cp -L /usr/lib/aarch64-linux-gnu/{libdl.so.2,libpthread.so.0,librt.so.1} sysroot/lib/
fi
if grep -q 'not found' dependencies; then cat dependencies >&2; exit 1; fi
while read -r name arrow file rest; do
    [ "$arrow" = '=>' ] || continue
    case "$name" in
        libc.so.*|libm.so.*|libdl.so.*|libpthread.so.*|librt.so.*) cp -L "$file" "sysroot/lib/$name"; continue ;;
    esac
    cp -L "$file" "stage/$name"
    owner=$(dpkg-query -S "$(readlink -f "$file")" 2>/dev/null | head -1 | cut -d: -f1 || true)
    if [ -z "$owner" ]; then owner=$(dpkg-query -S "$file" | head -1 | cut -d: -f1); fi
    cp -L "/usr/share/doc/$owner/copyright" "stage/licenses/$owner"
done <dependencies
cp /usr/share/common-licenses/{Apache-2.0,GPL-3,LGPL-2.1} stage/licenses/
# Old-style RPATH also covers indirect dependencies, e.g. libxml2's libicu.
patchelf --force-rpath --set-rpath '$ORIGIN' stage/fasrite
readelf --version-info stage/fasrite stage/*.so.* | grep -oE 'GLIBC_[0-9.]+' | sort -Vu | tail -1 >glibc
