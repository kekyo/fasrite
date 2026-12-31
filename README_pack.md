# fasrite

Faster native [Azurite (Azure Storage emulator)](https://github.com/Azure/Azurite) implementation

![fasrite](./images/fasrite-128.png)

[![Project Status: WIP – Initial development is in progress, but there has not yet been a stable, usable release suitable for the public.](https://www.repostatus.org/badges/latest/wip.svg)](https://www.repostatus.org/#wip)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## What Is This?

fasrite is a native C++ implementation of [Azurite](https://github.com/Azure/Azurite), Microsoft's official emulator for [Azure Storage](https://learn.microsoft.com/en-us/azure/storage/common/storage-introduction).
Its goal is to run the same workloads faster than the original Node.js implementation.

### Features

- fasrite supports most of Azurite's command-line options. You can run `fasrite ...` in place of `azurite ...`.
- We check compatibility by running Azurite's official tests without modification.
- We also check the code with Cppcheck, ASan, UBSan, Valgrind, and CodeQL.

### Supported Platforms and Package Formats

| OS      | Architecture          | npm |     deb     | AppImage | Windows installer | Portable | Container |
| :------ | :-------------------- | :-: | :---------: | :------: | :---------------: | :------: | :-------: |
| Linux   | x86-64 (amd64)        | Yes |     Yes     |   Yes    |         —         |   Yes    |    Yes    |
| Linux   | AArch64 (arm64)       | Yes |     Yes     |   Yes    |         —         |   Yes    |    Yes    |
| Linux   | Armv7 (armv7l, armhf) |  —  |     Yes     |   Yes    |         —         |   Yes    |    Yes    |
| Linux   | RISC-V (riscv64)      |  —  |     Yes     |    —     |         —         |   Yes    |    Yes    |
| Linux   | x86 (i686, i386)      |  —  | Debian only |   Yes    |         —         |   Yes    |     —     |
| Windows | x64 (x86_64)          | Yes |      —      |    —     |        Yes        |   Yes    |     —     |
| Windows | x86 (32-bit)          | Yes |      —      |    —     |        Yes        |   Yes    |     —     |

The deb packages target Debian 13 (trixie), Ubuntu 24.04, and Ubuntu 26.04.
Portable builds come as tar.gz archives for Linux and ZIP archives for Windows.
On Linux, the npm package, AppImage, and portable build require glibc.

---

## Installation

Download the package for your operating system and architecture from the [releases page](https://github.com/kekyo/fasrite/releases/) and install it.

You can also install fasrite with npm if you have Node.js 22 or later.

```bash
npm install -g fasrite
```

> The npm package uses Node.js only to launch fasrite, so you can start it the same way you start Azurite.
> The engine runs as native code.
> To avoid the startup cost of Node.js, choose another package format.

---

## Documents

For more information, [see the repository](https://github.com/kekyo/fasrite/).

## License

Under MIT.
