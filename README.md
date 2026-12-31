# fasrite

Faster native [Azurite (Azure Storage emulator)](https://github.com/Azure/Azurite) implementation

![fasrite](./images/fasrite-128.png)

[![Project Status: WIP – Initial development is in progress, but there has not yet been a stable, usable release suitable for the public.](https://www.repostatus.org/badges/latest/wip.svg)](https://www.repostatus.org/#wip)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![npm version](https://img.shields.io/npm/v/fasrite.svg)](https://www.npmjs.com/package/fasrite)

---

[(Japanese language is here / 日本語はこちら)](./README_ja.md)

> Please note that this English version of the document was machine-translated and then partially edited, so it may contain inaccuracies.
> We welcome pull requests to correct any errors in the text.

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

## Running from the Command Line

The fasrite CLI works much like Azurite's.

The following command starts the Blob, Queue, and Table services together and stores their data in `./fasrite-data`.
If you omit `--location`, fasrite stores data in the directory where you started it.
If you also use Azurite, give each emulator its own directory. Their storage formats are incompatible.

```bash
fasrite --location ./fasrite-data
```

By default, fasrite saves changes every 5 seconds. If you force it to stop, you may lose unsaved changes.
Use [`--durability group`](#durability-in-file-mode) to make fasrite sync changes to disk before reporting success.

Use in-memory mode to start with an empty store each time. fasrite discards all data when it exits.
You cannot combine this mode with `--location`.

```bash
fasrite --inMemoryPersistence
```

In both examples, the services listen on `127.0.0.1`, with Blob on port `10000`, Queue on `10001`, and Table on `10002`.
If your Azure SDK supports the development storage connection string, use `UseDevelopmentStorage=true` to connect.
Run `fasrite --help` to list all command-line options.

## Running with Podman or Docker

The fasrite container image is based on [Alpine Linux](https://alpinelinux.org/) and is available on Docker Hub.
You can run it much like the Azurite image.

The following command starts Blob, Queue, and Table together using [Podman](https://podman.io/).
For Docker, replace `podman` at the start of the command with `docker`.

```bash
podman run --rm \
  -p 127.0.0.1:10000:10000 \
  -p 127.0.0.1:10001:10001 \
  -p 127.0.0.1:10002:10002 \
  -v fasrite-data:/data \
  docker.io/kekyo/fasrite
```

This command publishes all three ports only on the host's loopback address (`127.0.0.1`).
After removing the container, you can reuse the same `fasrite-data` volume to keep your data.

## Features Specific to fasrite

### Selecting Services and Ports

To start a single service, set `--service` to `blob`, `queue`, or `table`.
This example starts the Blob service on port `11000` with in-memory storage and blob versioning enabled.

```bash
fasrite --service blob --port 11000 --inMemoryPersistence --versioning
```

If you specify `--port` without `--service`, only Blob starts.
With `--service all --port 11000`, Blob uses port `11000`, Queue uses `11001`, and Table uses `11002`.
You cannot combine `--port` with `--blobPort`, `--queuePort`, or `--tablePort`.

### Durability in File Mode

The default setting, `--durability periodic`, works much like Azurite's persistence strategy.
Every 5 seconds, fasrite saves data if anything has changed. It writes all remaining changes on a clean shutdown.
Clients can read the new values as soon as an update succeeds.
Press Ctrl+C to shut down cleanly. On Linux, you can also send SIGTERM.

If fasrite stops unexpectedly or the system loses power, you may lose updates made since the last completed save, even if fasrite reported success.
For example, a deleted Queue message may reappear, or a Table value may revert to its previous value.
The 5-second interval determines when saves start. If a save takes a long time or fails, you may also lose changes made more than 5 seconds earlier.

To wait for data to sync to disk before returning success, start fasrite with `--durability group`.

```bash
fasrite --location ./fasrite-data --durability group
```

The `group` mode syncs pending updates together. Use `--durability strict` to sync each update request separately.
Of the three modes, `periodic` is the fastest, followed by `group` and then `strict`.
Both `group` and `strict` sync the required payloads and update records to disk before returning success.
In all three modes, a Table batch update is a single transaction.

If a periodic save fails, fasrite logs the cause to standard error and returns HTTP 503 for update requests to the affected account and service until a retry succeeds.
If fasrite cannot determine whether a save succeeded, you must restart the server.
If the final save fails during shutdown, fasrite exits with code 1.

### Versioning and Account Settings

- Enable `--versioning` so you can retrieve earlier versions of a blob after you overwrite it.
  You cannot combine this option with `--accountConfigFilePath` or `--accountConfigAsJson`.
- In file mode, use `--accountStorePath FILE` to specify where fasrite stores account settings.

### Performance Tuning and Diagnostics

| Option | Description |
| :----- | :---------- |
| `--buffers N` | Set the number of file transfer buffers to 1, 2, 4, or 8. The default is 2. |
| `--hash-workers N` | Set the number of dedicated workers for hashing blob uploads on Linux. Choose 0, 1, 2, 4, or 8. The default is 2. Set it to 0 to disable dedicated workers. |
| `--accessLog` | Enable access logging. It is on by default. You cannot combine this option with `--silent`. |
| `--metrics` | Use `GET /__fasrite/metrics` to retrieve transfer volumes, processing times, and save results. Each request resets the counters. The `pending` field shows the current number of unsaved updates. |
| `--echo` | Start a server that echoes each HTTP request body back to the client for performance testing. |

---

## Benchmarks

We benchmarked Azurite 3.38.0 and fasrite 3.38.0 on the same PC (Core i9-12900KS, Ubuntu 24.04.5, Node.js 24.21.0).
We stored data on an NVMe SSD formatted with ext4 and ran the server and client on the same machine with access logging and diagnostic metrics disabled.
Other tests ran at the same time, so CPU and disk load varied between runs.

### 2,000 Requests with 8 Concurrent Clients

The [Azure SDK benchmark](benchmarks/compare.ts) used 8 concurrent clients to send a total of 2,000 requests per operation.
The table shows the median number of successful requests per second across three runs.
The figures in parentheses show fasrite's throughput as a multiple of Azurite's median for the same mode.
In file mode, fasrite used the default `periodic` setting. Each 10-row Table batch update counted as one request.

| Operation                       | Azurite (memory) | fasrite (memory) | Azurite (file) |  fasrite (file) |
| :------------------------------ | ---------------: | ---------------: | -------------: | --------------: |
| Write a 1 KiB blob              |            3,251 |    8,110 (2.49×) |            227 |  5,352 (23.60×) |
| Read a 1 KiB blob               |            4,387 |    5,225 (1.19×) |          3,649 |   3,860 (1.06×) |
| Write a 64 KiB blob             |            2,292 |    5,235 (2.28×) |            202 |  3,287 (16.28×) |
| Read a 64 KiB blob              |            4,174 |    4,975 (1.19×) |          2,127 |   2,697 (1.27×) |
| Send a 1 KiB Queue message      |            3,310 |    5,402 (1.63×) |             82 |  5,480 (67.23×) |
| Receive a 1 KiB Queue message   |              175 |   5,934 (33.85×) |            152 |  5,906 (38.89×) |
| Delete a Queue message          |              696 |  11,301 (16.24×) |            689 | 11,821 (17.15×) |
| Get one Table row               |            6,180 |    9,609 (1.55×) |          4,856 |   8,473 (1.74×) |
| Update 10 Table rows in a batch |            2,308 |    3,665 (1.59×) |          2,289 |   3,516 (1.54×) |

Both servers save metadata every 5 seconds, so a short run can finish before the first save.
The servers differ in when they sync payloads to disk.
[Azurite syncs each time it appends data to a file](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/persistence/FSExtentStore.ts#L630-L655).
In `periodic` mode, fasrite syncs the required payloads together during periodic saves and on clean shutdown.

### Sustained Updates over 60 Seconds

The [sustained load benchmark](benchmarks/sustained.ts) ran the four workloads below simultaneously with fasrite in file mode.
Each workload used a separate fasrite server and 8 concurrent clients that issued updates continuously for 60 seconds.
One operation was a complete send, receive, and delete cycle for Queue, a batch of 10 rows for Table, or a single overwrite for Blob.

Throughput and response times are medians across three runs. The p99 response time is the time within which 99% of operations completed.
We excluded setup and the final save at shutdown from the measurements.
After each run, we shut down each server cleanly, restarted it, and verified the remaining Queue message count, every Table row, and the contents of each blob.

| Workload                                  | group (ops/s) | periodic (ops/s) | group p99 (ms) | periodic p99 (ms) |
| :---------------------------------------- | ------------: | ---------------: | -------------: | ----------------: |
| Send, receive, and delete a Queue message |            68 |            2,185 |         130.67 |              9.33 |
| Update the same 10 Table rows             |           205 |            3,640 |          45.72 |              5.82 |
| Insert 10 new Table rows                  |           205 |            3,323 |          46.02 |              7.29 |
| Overwrite 1 KiB and 1 MiB blobs           |           202 |            8,387 |          59.40 |              4.29 |

Across all four workloads, `periodic` handled more updates and took longer to shut down cleanly.
When clients keep inserting new Table rows, the number of rows to save grows with the number of operations.
The server's resident memory usage peaked at about 2.67 GiB when it recovered about 2 million rows in `periodic` mode.
Shutdown took about 1.93 seconds, and the first read completed about 3.89 seconds after restart.

### Transfer Speed for Large Blobs

In a separate benchmark, we compared Azurite 3.38.0 with fasrite 3.38.0 using `group` mode for fasrite.
We ran the [64 MiB blob read benchmark](benchmarks/get.ts) in file mode.
fasrite used the default of two transfer buffers (`--buffers 2`).
Each run read the blob 12 times over a single connection. We compared the median transfer rates across three runs.

| Client                   |     Azurite |     fasrite | Speedup over Azurite |
| :----------------------- | ----------: | ----------: | -------------------: |
| Azure SDK for JavaScript | 1,732 MiB/s | 2,897 MiB/s |                1.67× |
| C++ benchmark client     | 1,933 MiB/s | 5,642 MiB/s |                2.92× |

---

## Limitations

- Like Azurite, fasrite is not intended to replace the Azure Storage cloud service.
  - We haven't evaluated fasrite's fault tolerance. Even in `strict` mode, fasrite is likely to be less resilient than Azure Storage.
  - As with Azurite, you cannot scale out file storage.
- fasrite supports both in-memory and file modes. Its on-disk format is incompatible with Azurite's.
- If Linux `io_uring` is unavailable in a container, fasrite falls back to libuv. Performance varies with the runtime environment.

## License

Under MIT.

## History

- 3.38.0
  - Initial public release, based on Azurite 3.38.0.
