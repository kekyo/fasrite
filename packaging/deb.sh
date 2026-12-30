#!/bin/bash
set -euo pipefail
cd /out
mkdir -p debian deb/{DEBIAN,usr/bin,usr/share/doc/fasrite}
touch debian/control
strip -o deb/usr/bin/fasrite fasrite
cp stage/LICENSE deb/usr/share/doc/fasrite/copyright
cp -r stage/{licenses,NOTICE} deb/usr/share/doc/fasrite/
dpkg-shlibdeps -O -e"deb/usr/bin/fasrite" >shlibs
