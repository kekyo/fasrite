#!/bin/bash
set -euo pipefail
arch=$1
if [[ -e /etc/apt/sources.list.d/ubuntu.sources ]]; then
    case "$arch" in arm64|armhf|riscv64) ;; *) exit 1;; esac
    . /etc/os-release
    sed -i '/^Types:/a Architectures: amd64' /etc/apt/sources.list.d/ubuntu.sources
    printf 'Types: deb\nURIs: http://ports.ubuntu.com/ubuntu-ports/\nSuites: %s %s-updates %s-security\nComponents: main universe\nArchitectures: %s\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' \
        "$VERSION_CODENAME" "$VERSION_CODENAME" "$VERSION_CODENAME" "$arch" >/etc/apt/sources.list.d/ports.sources
fi
dpkg --add-architecture "$arch"
