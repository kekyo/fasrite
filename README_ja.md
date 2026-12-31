# fasrite

[Azurite (Azure Storage emulator)](https://github.com/Azure/Azurite) の高速なネイティブ実装です。

![fasrite](./images/fasrite-128.png)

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

| OS      | アーキテクチャ         | npm |    deb     | AppImage | Windowsインストーラ | ポータブル版  | コンテナ |
| :--- | :--- | :-: | :-: | :-: | :-: | :-: | :-: |
| Linux   | x86-64（amd64）        |  ○  |     ○      |    ○     |          —          |       ○       |    ○     |
| Linux   | AArch64（arm64）       |  ○  |     ○      |    ○     |          —          |       ○       |    ○     |
| Linux   | Armv7（armv7l、armhf） |  —  |     ○      |    ○     |          —          |       ○       |    ○     |
| Linux   | RISC-V（riscv64）      |  —  |     ○      |    —     |          —          |       ○       |    ○     |
| Linux   | x86（i686、i386）      |  —  | Debianのみ |    ○     |          —          |       ○       |    —     |
| Windows | x64（x86_64）          |  ○  |     —      |    —     |          ○          |       ○       |    —     |
| Windows | x86（32ビット）        |  ○  |     —      |    —     |          ○          |       ○       |    —     |

debパッケージの対象はDebian 13（trixie）、Ubuntu 24.04、Ubuntu 26.04です。
ポータブル版はLinux用をtar.gz形式、Windows用をZIP形式で配布します。
Linux用のnpmパッケージ、AppImage、ポータブル版にはglibcが必要です。

---

## インストール方法

[ここから](https://github.com/kekyo/fasrite/releases/) 、お使いのOSとアーキテクチャに合うファイルをダウンロードして、インストールして下さい。

または、NPMパッケージを使用することも出来ます。NPMでインストールする場合はNode.js 22以上が必要です:

```bash
npm install -g fasrite
```

> 注意: Node.jsはランチャーとしてのみ使用され、エンジンはネイティブコードで動作します。
> Azuriteとの使用感を合わせるための仕様です。
> Node.jsの起動コストも削減したい場合は、他のパッケージを使用して下さい。

## コマンドラインから起動する

基本的に、AzuriteのCLIとほぼ同じです。

次の例では、Blob、Queue、Tableをまとめて起動し、データを `./fasrite-data` に保存します。
`--location` を省略すると、起動時の作業ディレクトリに保存します。
Azuriteと併用する場合は、別の保存先を使ってください（保存データに互換性はありません）。

```bash
fasrite --location ./fasrite-data
```

既定の保存間隔は5秒です。強制終了すると未保存の更新を失うことがあります。
成功応答の前にディスクへの同期を終えるには、[保存方法](#ファイルモードの保存方法)に `--durability group` を指定します。

起動するたびに空の状態から始めるには、メモリモードを使います。データは終了時に破棄されます。`--location` とは併用できません。

```bash
fasrite --inMemoryPersistence
```

どちらの例でも接続先は `127.0.0.1` で、ポートはBlobが `10000`、Queueが `10001`、Tableが `10002` です。
開発用の接続文字列に対応したAzure SDKでは `UseDevelopmentStorage=true` で接続できます。
起動オプションの一覧は `fasrite --help` で確認できます。

## PodmanまたはDockerで起動する

fasriteのコンテナイメージは[Alpine Linux](https://alpinelinux.org/)をベースにしています。
起動方法はAzuriteとほぼ同じです。

コンテナイメージはDocker Hubで公開されています。
以下のコマンドでは [Podman](https://podman.io/) を使ってBlob、Queue、Tableをまとめて起動します。
Dockerを使う場合は、先頭の `podman` を `docker` に置き換えてください。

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

## fasriteに固有の機能について

### サービスとポートの指定

`--service` で `blob`、`queue`、`table` のいずれかを指定すると、そのサービスだけを起動できます。
次の例ではBlobをポート `11000` で起動し、メモリモードでバージョン管理を有効にします。

```bash
fasrite --service blob --port 11000 --inMemoryPersistence --versioning
```

`--service` を省略して `--port` を指定すると、Blobだけが起動します。
`--service all --port 11000` と指定すると、Blob、Queue、Tableの順に `11000`、`11001`、`11002` を使います。
`--port` とサービス別の `--blobPort`、`--queuePort`、`--tablePort` は併用できません。

### ファイルモードの保存方法

既定の保存方法は `--durability periodic` です。
これは、Azuriteの保存戦略に似ていて、データに変更があるときだけ5秒ごとに保存し、正常終了時に残りの変更をすべて書き出します。
クライアントは、更新が成功するとすぐに新しい値を読み出せます。
正常終了させるにはCtrl+Cを押してください。LinuxではSIGTERMも使えます。

強制終了や電源断が起きると、成功応答を受け取っていても、最後に保存を終えた後の更新を失うことがあります。
例えば、削除したQueueメッセージが再び現れたり、Tableの値が元に戻ったりします。
5秒は保存を開始する間隔です。保存に時間がかかったり失敗したりすると、5秒より前の変更も失うおそれがあります。

ディスクへの同期を待ってから成功を返すには、起動時に `--durability group` を指定します。

```bash
fasrite --location ./fasrite-data --durability group
```

`group` は待機中の更新をまとめて同期します。更新要求ごとに同期するには `--durability strict` を指定してください（periodic --> group --> strictの順に速度は低下します）。
どちらも必要な本文と更新記録を同期してから成功を返します。Tableの一括更新はどの方式でも1件のトランザクションです。

定期保存に失敗すると、サーバーは原因を標準エラー出力に記録し、再試行で保存できるまで該当するアカウントとサービスへの更新要求にHTTP 503を返します。
保存の成否を判定できない場合は再起動が必要です。終了時に保存できなければ終了コードは1になります。

### バージョン管理とアカウント設定

- `--versioning` を指定すると、Blobを上書きした後も以前のバージョンを取得できます。
  `--accountConfigFilePath` や `--accountConfigAsJson` とは併用できません。
- ファイルモードでは `--accountStorePath FILE` でアカウント設定の保存先を指定できます。

### 性能の調整と診断

| オプション | 用途 |
| :--- | :--- |
| `--buffers N` | ファイル転送に使うバッファ数を1、2、4、8から選びます。既定は2です。                                                                                      |
| `--hash-workers N` | LinuxでBlobのアップロード時にハッシュを計算するワーカー数を0、1、2、4、8から選びます。既定は2です。0を指定すると専用のワーカーを使いません。             |
| `--accessLog` | アクセスログを出力します。既定で有効です。`--silent` とは併用できません。                                                                                |
| `--metrics` | `GET /__fasrite/metrics` で転送量や処理時間、保存結果を取得できます。取得時に集計をリセットします。未保存の更新件数 `pending` はその時点の値を示します。 |
| `--echo` | HTTPの性能測定用に、リクエストの本文をそのまま返すサーバーを起動します。                                                                                 |

---

## ベンチマーク

Azurite 3.38.0とfasrite 0.0.186を同じPC（Core i9-12900KS、Ubuntu 24.04.5、Node.js 24.21.0）で測定しました。
保存先はNVMe SSD（ext4）です。サーバーとクライアントを同じPCで動かし、アクセスログと診断用の計測を無効にしました。
測定中はほかの試験も動いていました。CPUやディスクの負荷は各回で異なります。

### 8並列で2,000件を処理した結果

[Azure SDKを使った比較](benchmarks/compare.ts)で、操作ごとに2,000件のリクエストを8並列で送りました。
表は1秒あたりの成功件数を3回測った中央値です。かっこ内はAzuriteの中央値に対する倍率です。
fasriteのファイルモードには既定の `periodic` を使いました。Tableの10行一括更新は1件と数えます。

| 操作 | Azurite（メモリ） | fasrite（メモリ） | Azurite（ファイル） | fasrite（ファイル） |
| :--- | ---: | ---: | ---: | ---: |
| Blob 書き込み（1 KiB）  |             3,251 |   8,110（2.49倍） |                 227 |    5,352（23.60倍） |
| Blob 読み出し（1 KiB）  |             4,387 |   5,225（1.19倍） |               3,649 |     3,860（1.06倍） |
| Blob 書き込み（64 KiB） |             2,292 |   5,235（2.28倍） |                 202 |    3,287（16.28倍） |
| Blob 読み出し（64 KiB） |             4,174 |   4,975（1.19倍） |               2,127 |     2,697（1.27倍） |
| Queue 送信（1 KiB）     |             3,310 |   5,402（1.63倍） |                  82 |    5,480（67.23倍） |
| Queue 受信（1 KiB）     |               175 |  5,934（33.85倍） |                 152 |    5,906（38.89倍） |
| Queue メッセージの削除  |               696 | 11,301（16.24倍） |                 689 |   11,821（17.15倍） |
| Table 1行の取得         |             6,180 |   9,609（1.55倍） |               4,856 |     8,473（1.74倍） |
| Table 10行の一括更新    |             2,308 |   3,665（1.59倍） |               2,289 |     3,516（1.54倍） |

両サーバーともメタデータの保存間隔は5秒です。短い測定では、保存を一度も挟まずに処理を終える場合があります。
本文ファイルを同期するタイミングには違いがあります。
[Azuriteは本文を追記するたびに同期](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/persistence/FSExtentStore.ts#L630-L655)し、fasriteの `periodic` は定期保存時と正常終了時に必要な本文をまとめて同期します。

### 60秒間更新を続けた結果

[継続負荷の測定](benchmarks/sustained.ts)ではfasriteのファイルモードで下表の4つの負荷を同時に実行しました。
負荷ごとに別のサーバーを起動し、それぞれ8並列で60秒間、更新を続けました。
Queueは送信から削除までを1件、Tableは10行の一括更新を1件、Blobは上書き1回を1件と数えます。

処理件数と応答時間は3回の中央値です。p99は全件のうち99%がその時間内に処理を終えたことを示します。
準備と終了時の保存は測定時間から除きました。各回とも正常終了後に再起動し、Queueの残件数、Tableの全行、Blobの本文を照合しました。

| 負荷 | group（件/秒） | periodic（件/秒） | group のp99（ms） | periodic のp99（ms） |
| :--- | ---: | ---: | ---: | ---: |
| Queue 送信・受信・削除    |             68 |             2,185 |            130.67 |                 9.33 |
| Table 同じ10行を更新      |            205 |             3,640 |             45.72 |                 5.82 |
| Table 新しい10行を追加    |            205 |             3,323 |             46.02 |                 7.29 |
| Blob 1 KiBと1 MiBの上書き |            202 |             8,387 |             59.40 |                 4.29 |

4つの負荷すべてで `periodic` のほうが多くの更新を処理し、正常終了に時間がかかりました。
Tableに新しい行を追加し続けると、処理件数の増加に伴って保存する行数も増えます。
`periodic` で約200万行を復旧したとき、サーバーの最大常駐メモリは約2.67 GiBでした。停止に約1.93秒、再起動から最初の読み出しまでに約3.89秒かかりました。

### 大きなBlobの転送速度

次はAzurite 3.38.0とfasrite 3.38.0で別途測定した結果です。fasriteの保存方法は `group` です。
ファイルモードで[64 MiBのBlobを読み出すベンチマーク](benchmarks/get.ts)を実行しました。
fasriteの転送バッファ数は既定の2（`--buffers 2`）です。
1接続で12回読み出す測定を3回行い、転送速度の中央値を比較しました。

| クライアント | Azurite | fasrite | Azuriteに対する倍率 |
| :--- | ---: | ---: | ---: |
| JavaScript用Azure SDK   | 1,732 MiB/s | 2,897 MiB/s |              1.67倍 |
| C++の測定用クライアント | 1,933 MiB/s | 5,642 MiB/s |              2.92倍 |

---

## 制限

- Azuriteと同様に、fasriteはAzure Storageクラウドサービスそのものを置き換えることが目的ではないことに注意して下さい:
  - そもそも耐障害性評価は行われていません。耐障害性は、`strict`モードを使用したとしても劣ると思われます。
  - Azurite同様に、ファイルストレージのスケールアウトは出来ません。
- メモリモードとファイルモードを使用できますが、ファイルモード時の保存ファイルフォーマットは、Azuriteと互換性がありません。
- コンテナでLinuxのio_uringを使用できない場合はlibuvを使います。実行環境によって処理速度が変わります。

## ライセンス

Under MIT.
