# fasrite

Faster native [Azurite](https://github.com/Azure/Azurite) implementation

[![Project Status: WIP – Initial development is in progress, but there has not yet been a stable, usable release suitable for the public.](https://www.repostatus.org/badges/latest/wip.svg)](https://www.repostatus.org/#wip)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

---

## What Is This?

fasrite is a work-in-progress local emulator for Azure Storage Blob, Queue and Table services. Its CLI targets the combined [Azurite 3.38.0 command](https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d). [日本語](docs/ja/README.md)

Run `fasrite` to store data in the current directory. The default HTTP endpoints use 127.0.0.1 on ports 10000, 10001 and 10002 respectively. With the default development account, Azure SDK clients can use `UseDevelopmentStorage=true`.

## Running fasrite

Choose a separate workspace from Azurite. The on-disk formats differ and fasrite cannot import an existing Azurite database. This example sets the workspace and ports and disables access logging.

```sh
fasrite -s -l ./data --blobPort 11000 --queuePort 11001 --tablePort 11002 --disableTelemetry
```

For disposable data, keep up to 64 MiB of Blob and Queue payloads in memory and append diagnostics to a file. The default limit is half of physical memory. Table rows and metadata are outside the limit.

```sh
fasrite --inMemoryPersistence --extentMemoryLimit 64 -d ./logs/debug.log --disableTelemetry
```

## Switching from Azurite

- Run `fasrite --help` for options. Use IPv4 addresses or `localhost` for host options such as `--blobHost`. Port 0 reports the assigned port at startup.
- `--silent` keeps startup messages, errors and `--debug FILE` output. fasrite sends no telemetry.
- For HTTPS, use `--cert CERT.pem --key KEY.pem` or `--cert CERT.pfx --pwd PASSWORD`. Command history and process listings may expose passwords. `--oauth basic` requires HTTPS.
- `--loose` accepts some unsupported Blob headers and a body when creating an Append Blob. Use `--disableProductStyleUrl` to read the account from the URL path.
- `--service queue --port 0` uses fasrite-specific options. Use either `--port` or service-specific ports.

To build on Linux, initialize the Git submodules and install GCC, Make, pkg-config, Cppcheck and development packages for liburing, OpenSSL and libxml2. Run `make` to produce `build/fasrite`. The runtime requires io_uring.

## Choosing a memory allocator

Linux builds use the system allocator by default. If you repeatedly read and update highly fragmented blobs, install the [jemalloc](https://jemalloc.net/) development package and try `make ALLOCATOR=jemalloc`. The resulting `build/jemalloc/fasrite` can retain more memory after connections close. `make ALLOCATOR=system` builds the default `build/fasrite` separately.

---

## License

Under MIT.
