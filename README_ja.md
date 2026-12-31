# fasrite

[Azurite](https://github.com/Azure/Azurite) の高速なネイティブ実装

[![Project Status: WIP – Initial development is in progress, but there has not yet been a stable, usable release suitable for the public.](https://www.repostatus.org/badges/latest/wip.svg)](https://www.repostatus.org/#wip)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![npm version](https://img.shields.io/npm/v/fasrite.svg)](https://www.npmjs.com/package/fasrite)

---

[(English language is here)](./README.md)

## これは何？

[Azurite](https://github.com/Azure/Azurite) の、C++による高速なネイティブ実装です。

AzuriteはMicrosoft Azureの [Azure Storage](https://learn.microsoft.com/ja-jp/azure/storage/common/storage-introduction) の公式エミュレーターです。
AzuriteはNode.jsで実装されていますが、fasriteはAzuriteをC++で再実装し、高速に動作させることを目的としています。

### 特徴

- AzuriteのCLIとほぼ同じオプションを使えます。`azurite ...` の代わりに `fasrite ...` で起動できます。
- Azuriteの公式テストをそのまま使って互換性を確認しています。
- 追加で、CppCheck, ASan, UBSan, Valgrind, CodeQLによるコード検査を行っています。

### 対応OSと配布形式

| OS      | アーキテクチャ         | npm |    deb     | AppImage | Windowsインストーラ | ポータブルZIP | コンテナ |
| ------- | ---------------------- | :-: | :--------: | :------: | :-----------------: | :-----------: | :------: |
| Linux   | x86-64（amd64）        |  ○  |     ○      |    ○     |          —          |       ○       |    ○     |
| Linux   | AArch64（arm64）       |  ○  |     ○      |    ○     |          —          |       ○       |    ○     |
| Linux   | Armv7（armv7l、armhf） |  —  |     ○      |    ○     |          —          |       ○       |    ○     |
| Linux   | RISC-V（riscv64）      |  —  |     ○      |    —     |          —          |       ○       |    ○     |
| Linux   | x86（i686、i386）      |  —  | Debianのみ |    ○     |          —          |       ○       |    —     |
| Windows | x64（x86_64）          |  ○  |     —      |    —     |          ○          |       ○       |    —     |
| Windows | x86（32ビット）        |  ○  |     —      |    —     |          ○          |       ○       |    —     |

debパッケージの対象はDebian 13（trixie）、Ubuntu 24.04、Ubuntu 26.04です。
Linux用のnpmパッケージ、AppImage、ポータブルZIPにはglibcが必要です。

---

## 使用方法

[ここから](https://github.com/kekyo/fasrite/releases/) 、お使いのOSとアーキテクチャに合うファイルをダウンロードして、インストールして下さい。

### コマンドラインから起動する

NPMでインストールする場合はNode.js 22以上が必要です。

```bash
npm install -g fasrite
```

次の例ではBlob、Queue、Tableをまとめて起動し、データを `./fasrite-data` に保存します。
`--location` を省略すると、起動時の作業ディレクトリに保存します。Azuriteとは別の保存先を使ってください。

```bash
fasrite --location ./fasrite-data
```

起動するたびに空の状態から始めるには、メモリモードを使います。データは終了時に破棄されます。`--location` とは併用できません。

```bash
fasrite --inMemoryPersistence
```

どちらの例でも接続先は `127.0.0.1` で、ポートはBlobが `10000`、Queueが `10001`、Tableが `10002` です。
開発用の接続文字列に対応したAzure SDKでは `UseDevelopmentStorage=true` で接続できます。
起動オプションの一覧は `fasrite --help` で確認できます。

### PodmanまたはDockerで起動する

fasriteのコンテナイメージはDocker Hubで公開されています。
次のコマンドでBlob、Queue、Tableをまとめて起動できます。
Dockerを使う場合は先頭の `podman` を `docker` に置き換えてください。

```bash
podman run --rm \
  -p 127.0.0.1:10000:10000 \
  -p 127.0.0.1:10001:10001 \
  -p 127.0.0.1:10002:10002 \
  -v fasrite-data:/data \
  docker.io/kekyo/fasrite
```

3つのポートの公開先はホストの `127.0.0.1` だけです。
コンテナを削除しても、同じボリューム `fasrite-data` を指定すればデータを引き継げます。

## fasriteに固有の機能

### サービスとポートの指定

`--service` で `blob`、`queue`、`table` のいずれかを指定すると、そのサービスだけを起動できます。
次の例ではBlobをポート `11000` で起動し、メモリモードでバージョン管理を有効にします。

```bash
fasrite --service blob --port 11000 --inMemoryPersistence --versioning
```

`--service` を省略して `--port` を指定すると、Blobだけが起動します。
`--service all --port 11000` と指定すると、Blob、Queue、Tableの順に `11000`、`11001`、`11002` を使います。
`--port` とサービス別の `--blobPort`、`--queuePort`、`--tablePort` は併用できません。

### データの保存とバージョン管理

- `--versioning` を指定すると、Blobを上書きした後も以前のバージョンを取得できます。`--accountConfigFilePath` や `--accountConfigAsJson` とは併用できません。
- ファイルモードでは `--accountStorePath FILE` でアカウント設定の保存先を指定できます。
- ファイルモードでは既定の `--durability group` で待機中の更新をまとめてディスクに同期します。更新ごとに同期するには `--durability strict` を指定します。どちらも同期が完了してから成功を返します。

### 性能の調整と診断

| オプション         | 用途                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--buffers N`      | ファイル転送に使うバッファ数を1、2、4、8から選びます。既定は2です。                                                                          |
| `--hash-workers N` | LinuxでBlobのアップロード時にハッシュを計算するワーカー数を0、1、2、4、8から選びます。既定は2です。0を指定すると専用のワーカーを使いません。 |
| `--accessLog`      | アクセスログを出力します。既定で有効です。`--silent` とは併用できません。                                                                    |
| `--metrics`        | `GET /__fasrite/metrics` で転送量や処理時間をJSONで取得できます。取得するたびにカウンターがリセットされます。                                |
| `--echo`           | HTTPの性能測定用に、リクエストの本文をそのまま返すサーバーを起動します。                                                                     |

---

### ベンチマーク

Azurite 3.38.0とfasrite 0.0.178で、Blobの読み書き、Queueのメッセージ操作、Tableの行の取得と更新を比較しました。
サーバーとクライアントは同じPC（Core i9-12900KS、Ubuntu 24.04、Node.js 24.21.0）で実行し、ファイルはNVMe SSD（ext4）に保存しました。
アクセスログは両サーバーとも無効です。fasriteでは既定の `--durability group` と `--hash-workers 2` を使いました。

#### 1秒あたりの処理件数

[Azure SDKを使ったベンチマーク](benchmarks/compare.ts)で、保存先をメモリとファイルに切り替えて測定しました。
各条件で2,000件のリクエストを8並列で送信し、1秒あたりの成功件数を表にまとめました。
かっこ内は同じ保存方法でのAzuriteに対する倍率です。

| 操作                    | Azurite（メモリ） | fasrite（メモリ） | Azurite（ファイル） | fasrite（ファイル） |
| ----------------------- | ----------------: | ----------------: | ------------------: | ------------------: |
| Blob 書き込み（1 KiB）  |             3,117 |   8,696（2.79倍） |                 338 |       633（1.87倍） |
| Blob 読み出し（1 KiB）  |             5,226 |   6,094（1.17倍） |               4,445 |     5,975（1.34倍） |
| Blob 書き込み（64 KiB） |             2,504 |   7,735（3.09倍） |                 325 |       440（1.35倍） |
| Blob 読み出し（64 KiB） |             4,533 |   5,570（1.23倍） |               4,032 |     5,284（1.31倍） |
| Queue 送信（1 KiB）     |             3,656 |   5,972（1.63倍） |                 151 |       623（4.13倍） |
| Queue 受信（1 KiB）     |               182 |  6,188（34.02倍） |                 180 |       611（3.40倍） |
| Queue メッセージの削除  |               755 | 12,140（16.07倍） |                 716 |       617（0.86倍） |
| Table 1行の取得         |             6,684 |   9,875（1.48倍） |               5,594 |     9,546（1.71倍） |
| Table 10行の一括更新    |             2,435 |   3,805（1.56倍） |               2,490 |       605（0.24倍） |

ファイルモードの結果には更新をディスクに保存するタイミングの違いも含まれます。
Azuriteは[Blobのメタデータを定期的に保存](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/persistence/LokiBlobMetadataStore.ts#L153-L154)しますが、fasriteは待機中の更新をまとめてディスクに同期してから成功を返します。

#### 大きなBlobの転送速度

ファイルモードで[64 MiBのBlobを読み出すベンチマーク](benchmarks/get.ts)も実行しました。
fasriteの転送バッファ数は既定の2（`--buffers 2`）です。
1接続で12回読み出す測定を3回行い、転送速度の中央値を比較しました。

| クライアント            |     Azurite |     fasrite | Azuriteに対する倍率 |
| ----------------------- | ----------: | ----------: | ------------------: |
| JavaScript用Azure SDK   | 1,732 MiB/s | 2,897 MiB/s |              1.67倍 |
| C++の測定用クライアント | 1,933 MiB/s | 5,642 MiB/s |              2.92倍 |

---

## 制限

- メモリモードとファイルモードを使用できますが、ファイルモード時の保存ファイルフォーマットは、Azuriteと互換性はありません。
- Docker Image版では、Linux io_uringが使用できないため、パフォーマンスに影響があります。

## ライセンス

Under MIT.
