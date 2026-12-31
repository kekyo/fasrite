#!/bin/bash
set -euo pipefail
export ARCH=$1
directory=$2
output=$3
tools=build/package/tools
tool=appimagetool-x86_64.AppImage
mkdir -p "$tools"
while read -r hash url; do
    name=${url##*/}
    case "$name" in "$tool"|runtime-"$ARCH"|LICENSE) ;; *) continue ;; esac
    file=$tools/$name
    if ! printf '%s  %s\n' "$hash" "$file" | sha256sum --status -c -; then
        curl --fail --silent --show-error --location --proto '=https' --retry 3 "$url" -o "$file.tmp"
        printf '%s  %s\n' "$hash" "$file.tmp" | sha256sum -c -
        mv "$file.tmp" "$file"
    fi
done <packaging/appimage.sha256
chmod +x "$tools/$tool"
cp "$tools/LICENSE" "$directory/usr/bin/licenses/AppImage-runtime"
cp packaging/fasrite.desktop images/fasrite.svg "$directory"
ln -s usr/bin/fasrite "$directory/AppRun"
"$tools/$tool" --appimage-extract-and-run --no-appstream --runtime-file "$tools/runtime-$ARCH" "$directory" "$output"
chmod +x "$output"
