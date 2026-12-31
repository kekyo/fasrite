#!/bin/bash
set -euo pipefail
cd /out
mkdir -p debian deb/{DEBIAN,usr/bin,usr/share/doc/fasrite}
touch debian/control
"$(dpkg-architecture -a"$1" -qDEB_HOST_GNU_TYPE)-strip" -o deb/usr/bin/fasrite fasrite
cp stage/LICENSE deb/usr/share/doc/fasrite/copyright
cp -r stage/{licenses,NOTICE} deb/usr/share/doc/fasrite/
# Verify the actual providers in addition to dpkg's metadata. Ubuntu has
# loader diversions during usrmerge and the armhf symbols list omits the
# versioned __aeabi_atexit export even though libstdc++ provides it.
export LC_ALL=C
if ! dpkg-architecture -a"$1" -c 'dpkg-shlibdeps -O -edeb/usr/bin/fasrite' >shlibs 2>shlibs.log; then
    cat shlibs.log >&2
    exit 1
fi
LD_BIND_NOW=1 deb/usr/bin/fasrite --version
while IFS= read -r line; do
    case "$line" in
        "dpkg-shlibdeps: warning: diversions involved"*)
            read -r diversion
            loader=$(readelf -l deb/usr/bin/fasrite | sed -n 's|.*interpreter: \(.*\)\]|\1|p')
            [[ $diversion = "diversion by libc6 from: $loader" || $diversion = "diversion by libc6 to: $loader.usr-is-merged" ]]
            dpkg-query -S "$(readlink -f "$loader")" | grep -F "libc6:$1:"
            grep -q 'libc6 (' shlibs ;;
        "dpkg-shlibdeps: warning: "*"unresolvable reference to symbol __aeabi_atexit@CXXABI_ARM_1.3.3:"*)
            [[ $1 = armhf ]]
            readelf -Ws /usr/lib/arm-linux-gnueabihf/libstdc++.so.6 | grep -F '__aeabi_atexit@@CXXABI_ARM_1.3.3'
            grep -q 'libstdc++6 (' shlibs ;;
        *) echo "$line" >&2; exit 1 ;;
    esac
done <shlibs.log
