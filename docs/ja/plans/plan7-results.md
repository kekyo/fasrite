# fasrite のビルド検査、実行時の最適化、Azurite CLI 互換性の改善結果（Plan7）

[Plan7](plan7-build-validation-and-cli-compatibility.md) を `feature/plan7` で実施しました。基準は `ee47fce2`、全体試験に使ったリビジョンは `5c554d70` です。4 個のサブモジュールは変更せず、Azurite 3.38.0 を `b84d407d`、cardio 1.6.0 を `4796dd83` に固定しました。

- Azurite の統合コマンドと同じ起動引数で 3 サービスを利用できます。引数を省略すると作業ディレクトリに保存します。保存形式が異なるため、既存の Azurite データとは別の保存先を指定してください。
- CRC64 は実行時に CPU を判定し、PCLMUL と汎用処理を自動で選びます。
- Linux では計測後に jemalloc を既定に変更しました。1,024 分割した Blob の試験では処理量が約 31% 増え、1 万接続を閉じた後のメモリ使用量も増えました。システム標準の malloc は `make ALLOCATOR=system` で選べます。
- ビルドと試験の CI を整備しました。非公開リポジトリでの CodeQL の検証は保留です。

この記録では、システム標準の malloc を使ったビルドを「標準版」と呼びます。既定を変更した後も、性能比較の基準には標準版を使います。

| 試験 | 基準の合格数 | 今回の合格数 | 失敗 | SKIP | 未対応宣言 | 対象外宣言 |
|---|---:|---:|---:|---:|---:|---:|
| Linux、標準版 | 124 | 135 | 0 | 0 | — | — |
| Linux、jemalloc 版 | — | 135 | 0 | 0 | — | — |
| Wine、単独で再実行 | 90 | 101 | 0 | 34 | — | — |
| 公式テスト、メモリ保存 | 1,600 | 1,600 | 0 | 6 | 114 | 18 |
| 公式テスト、ファイル保存 | 1,616 | 1,616 | 0 | 6 | 98 | 18 |
| Windows 11 実機、公式テストの抜粋 | 282 | 282 | 0 | 0 | — | — |

Linux の 135 件には移植版 15 件が含まれます。公式テストには Wine で動かす `exe` の 10 件を各保存モードで含めています。実機の結果は別集計です。公式テストには既知の SKIP と未対応の宣言が残っています。

## 第1段階　ビルドと Cppcheck

[Makefile](../../../Makefile) で Linux 本体、障害注入用の `FASRITE_TEST`、ドライバーとベンチマーク、MinGW 用の検査を分けました。Cppcheck 2.13.0 で `warning`、`performance`、`portability` を有効にし、指摘があるとビルドを止めます。サブモジュールのソースは検査対象から外しています。

- `make clean` 後の並列ビルド、`make cppcheck`、変更なしの `make` に成功しました。変更なしでも検査し、実行ファイルは再リンクしません。
- 一時的なヘッダーだけを変更してヌルポインターの参照を入れると、通常ビルドで `nullPointer` を検出して失敗しました。修正後は成功しました。
- [storage.cpp](../../../src/storage.cpp) で、コルーチンの中断中もパスを所有するための値渡しと、完了通知の前にキューから外すトランザクションへの参照に限って、理由を添えて 2 件の誤検出を抑制しました。Linux と MinGW でほかに指摘は残っていません。

## 第2段階　メモリと未定義動作

| コマンド | 検査範囲 | 結果 |
|---|---|---|
| `make test-asan` | AddressSanitizer、通常の試験と終了処理 | 135 件合格。診断なし |
| `make test-ubsan` | UndefinedBehaviorSanitizer、通常の試験と終了処理 | 135 件合格。診断なし |
| `make test-valgrind` | Valgrind 3.22.0 の Memcheck で 11 プロセスを検査 | 11 件ともエラー 0。正常終了 10 件の未解放量は各 0 バイト |

出力を `build/asan`、`build/ubsan`、`build/valgrind` に分けました。各構成の `logs` と試験出力で実行ファイルと終了状態を確認しています。[専用の試験](../../../tests/diagnostics.ts)では 1 接続と 8 接続の POST、途中切断、3 サービスの保存と再起動、更新記録への書き込み失敗、追記中の強制終了を検査しました。

計画時に SIGTERM で終了させた 1 回の POST では、Memcheck が 1,000 バイトを `possibly lost` と報告していました。診断用ビルドで標準入力を閉じて受付を止め、進行中の処理を終えてから終了すると、正常終了の全プロセスでヒープを解放できました。通常の SIGTERM と強制終了はこの判定に含めていません。

強制終了を模した終了コード 71 の 1 件では、`definitely lost` と `indirectly lost` は 0 バイト、`possibly lost` は 12,398 バイト、`still reachable` は 401,527 バイトでした。この 1 件でも不正な読み書きは失敗として扱います。io_uring でカーネルが書き込んだデータは、完了時に実際の読み取りバイト数だけを Memcheck に通知します。

検査用の一時プログラムで、ヒープの範囲外アクセス、符号付き整数のオーバーフロー、不正な書き込みをそれぞれ起こしました。3 種類とも診断を記録し、親の試験が失敗しました。検査後の標準版にサニタイザーと jemalloc の動的リンクはありません。

## 第3段階　GitHub Actions

[ビルドと試験](../../../.github/workflows/ci.yml)と [CodeQL](../../../.github/workflows/codeql.yml) を分けました。`main`、`develop`、`feature/**` への push、`main` と `develop` 向けの pull request、手動実行に対応しています。

[途中の CI](https://github.com/kekyo/fasrite/actions/runs/52765536823) では Wine 用ディレクトリが存在せず、`test-wine` の終了コード 2 がジョブと CI 全体の失敗に反映されました。初回にディレクトリを作り、短時間で繰り返す CLI 試験中は Wine を起動したままにするよう修正しました。

新たにチェックアウトした環境で、CI の Wine ジョブと同じコマンドを実行しました。意図的に失敗する試験を 1 件加えると終了コードは 2、その試験を外すと 0 です。この確認は手元だけで行いました。

[修正後の CI](https://github.com/kekyo/fasrite/actions/runs/52767147340) では Ubuntu 24.04 の 6 ジョブすべてが成功しました。標準版のジョブで 135 件の合格と QEMU による CPU 切り替えを確認しました。残る 5 ジョブは jemalloc、ASan、UBSan、Valgrind、MinGW と Wine の検査です。

両ワークフローを actionlint で検査しました。CodeQL のビルド方式は C/C++ が `manual`、JavaScript/TypeScript が `none` です。非公開リポジトリのため、CodeQL の 2 ジョブだけは失敗を許容しています。解析の成否、対象の網羅性、検出内容の確認は後日行います。

## 第4段階　Windows 11 実機と Wine

[転送用パッケージの作成](../../../tests/rover/package.ts)は `make windows-test-package` で行えます。接続先は利用者が管理する `.agent-rover` の `win11` です。`make test-windows-rover` はパッケージの作成から [実機での試験と後片付け](../../../tests/rover/run.ts)までを実行します。GitHub Actions から実機への接続は行いません。

作業ディレクトリと、同じリビジョンを新たにチェックアウトした環境の両方で試験しました。転送対象は 15,792 ファイルです。実機で各ファイルのハッシュを照合し、 Windows 11 x64（10.0.26200）、Node.js 24.21.0 で次の件数を確認しました。

| 区分 | 合格した内容 |
|---|---|
| 公式テスト | Windows のパスを含む環境設定 49 件、UTF-8 3 件。メモリとファイルで各 Block Blob 91 件、Queue 9 件、Table 15 件。計 282 件 |
| 通信 | Winsock の接続リセット後に再要求。IOCP で送信中断後に別の接続で再取得し、再起動後のデータも確認 |
| 書き込み障害 | `write`、`data-sync`、`journal-write` で旧データ、`journal-sync` で新データを復旧 |
| 強制終了 | `switch`、`snapshot-ready`、`published`、`retired` の 4 か所で再起動後の内容が一致 |
| 追加の試験 | CLI の引数・ログ・待ち受け設定、CRC64 の自動選択と汎用処理 |

実機上で意図的に 23 を返すプロセスを実行し、手元で同じ終了コードを受け取りました。最初の試行では依存パッケージの深いディレクトリを削除しきれなかったため、転送記録を照合して回収しました。現在は同梱した Node.js で依存パッケージを削除してから作業ディレクトリを解放します。再実行では試験と後片付けがともに 0 で終了し、同じ実機に再接続できました。

Wine 9.0 の試験では再起動中に有効期限 1 秒が過ぎることがあるため、Queue の順序確認と期限切れを別のメッセージで検査しました。全体試験では複数のビルドと同時に実行した際に、96 件の書き込みを同期する試験が 15 秒でタイムアウトしました。ビルドと分けて同じ制限時間で 2 回実行し、どちらも 101 件合格、34 件 SKIP でした。GitHub Actions の Wine ジョブでも合格しました。

## 第5段階　CPU に応じた SIMD の自動選択

[CRC64 の実装](../../../src/crc64.cpp)では x86-64 で実行時に SSE2 と PCLMUL の両方が使えることを確認し、256 バイト以上の入力で専用処理を選びます。短い入力、端数、非対応 CPU では表を使います。利用者による起動オプションの指定は不要です。

| `make test-simd` と実機試験 | 実際に選んだ処理 |
|---|---|
| Linux と Windows 11 の実機 | PCLMUL。検査用に機能を無効化すると表 |
| QEMU 8.2.2、`max,+pclmulqdq` | PCLMUL |
| 同じ Linux バイナリ、`max,-pclmulqdq` | 表 |

[チェックサム試験](../../../benchmarks/checksum.cpp)では長さ 0、1、63～65、255～257 バイト、大きな入力、先頭位置をずらした入力、分割計算で参照値と一致しました。非対応 CPU の試験は QEMU で実施し、不正命令による停止はありませんでした。非対応の実機では未検証です。Linux 実機の `make bench-checksum` で、自動選択を含む CRC64 は 28,466.6 MiB/s、汎用処理は 2,589.18 MiB/s でした。

## 第6段階　Azurite CLI との互換性

[固定版の Azurite](https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d) の統合コマンドと [fasrite の引数定義](../../../src/cli.cpp)を照合しました。長い名前 26 種類と短縮形 6 種類を受け付けます。名前が未対応のオプションはありません。受け付ける値や保存形式には次の違いがあります。

| 引数 | 分類 | 確認した動作と制約 |
|---|---|---|
| `-h`、`--help`、`help` | 共通 | 使用法を表示して終了。起動せず、保存先も作らない |
| `-v`、`--version`、`version` | 仕様差 | fasrite の名前と互換対象の Azurite 3.38.0 を表示 |
| `-l`、`--location` | 仕様差 | 省略時は現在のディレクトリ。空白を含むパスも指定可能。既存の Azurite データベースを検出した場合は起動を拒否。相互のデータ移行は未対応 |
| `--inMemoryPersistence` | 共通 | 終了時にデータを破棄。`--location` との併用はエラー |
| `--extentMemoryLimit` | 仕様差 | 1 MB を 1,048,576 バイトで計算。0 と小数を受け付ける。既定は物理メモリの半分。Blob と Queue の本文を全アカウントで共有し、Table や管理情報は含めない |
| `--blobHost`、`--queueHost`、`--tableHost` | 仕様差 | 既定は 127.0.0.1。IPv4 アドレスと `localhost` を受理。IPv6 と一般のホスト名は未対応 |
| `--blobPort`、`--queuePort`、`--tablePort` | 共通 | 既定は順に 10000、10001、10002。0 で OS が割り当てたポートを起動時に表示 |
| `--blobKeepAliveTimeout`、`--queueKeepAliveTimeout`、`--tableKeepAliveTimeout` | 共通 | サービス別に秒単位で設定。0 は既定の 5 秒。1 秒を指定して再利用と猶予時間後の切断を確認 |
| `-s`、`--silent` | 共通 | 既定で出力するアクセスログを止める。起動通知とエラーは残る |
| `-d`、`--debug FILE` | 仕様差 | ファイル名が必須。上位ディレクトリを作って追記。`--silent` でも起動と要求を記録。診断文面は fasrite 固有 |
| `-L`、`--loose` | 仕様差 | Blob の 4 ヘッダーと Append Blob 作成時の本文を許容。認証は引き続き必要 |
| `--disableProductStyleUrl` | 共通 | ホスト名にかかわらずパスからアカウントを決定。署名付きの要求とセカンダリを確認 |
| `--disableTelemetry` | 仕様差 | 指定の有無にかかわらず fasrite から送信しない |
| `--skipApiVersionCheck` | 共通 | 新しい API バージョンの検査を省略。環境変数 `AZURITE_SKIP_API_VERSION_CHECK` では小文字の `true` のみ有効 |
| `--accountConfigFilePath`、`--accountConfigAsJson` | 共通 | ファイルか JSON のいずれかを指定。複数アカウント、重複、保存済み設定との統合を検査 |
| `--cert`、`--key`、`--pwd`、`--oauth basic` | 共通 | PEM と鍵、または PFX とパスワードで HTTPS を使用。OAuth は TLS 必須。鍵の不一致、パスワードの誤り、未知の OAuth 設定では起動を拒否 |

`--loose` の対象は `x-ms-range-get-content-crc64`、`x-ms-encryption-key`、`x-ms-encryption-key-sha256`、`x-ms-encryption-algorithm` です。各ヘッダー付きの取得で 500 から 200、本文付きの Append Blob 作成で 400 から 201 に応答が変わりました。

[引数とログの試験](../../../tests/cli.ts)では未知のオプション、値の不足、不正な数値、ポートの衝突、併用できない指定も検査しました。fasrite は値を空白か `=` で区切ることができ、同じ時間設定を繰り返した場合は最後の値を使います。両 CLI に渡すスクリプトでは各引数を一度だけ、値を空白で区切って指定してください。たとえば固定版の Azurite では `--blobPort=0` が既定ポートのままになる違いがあります。

アクセスログと診断ファイルに認証ヘッダーや SAS 署名を出さないことを確認しました。当初は符号化した引数名を含む 3 通りのうち 1 通りしか署名を隠せませんでした。URL のデコードを要求処理と共用し、`sig`、`s%69g`、`%53%49%47` のすべてを伏せ字にしました。起動時のログ書き込みに失敗する場合は終了コード 1 です。パスワードを引数に渡すとシェルの履歴や OS のプロセス一覧に残る場合があります。

[容量の試験](../../../tests/native/cli.test.ts)ではスナップショットが共有する本文の二重計上を防ぎ、上限を超えると 409 と `MemoryExtentStoreAtSizeLimit` を返して元のデータを保つことを確認しました。削除と送信途中の切断で空いた容量は別の要求やアカウントで再利用できます。

### コマンド名を置き換えた例

```sh
fasrite
fasrite -s -l ./data --blobPort 11000 --queuePort 11001 --tablePort 11002 --disableTelemetry
fasrite --inMemoryPersistence --extentMemoryLimit 64 -d ./logs/debug.log --disableTelemetry
```

それぞれ別の空のディレクトリで同じ引数を使い、比較用の Azurite には無指定時にも `--disableTelemetry` を追加しました。SDK で作成して読み戻したのは Blob の本文、Queue のメッセージ、Table の行です。両 CLI とも、再起動後に既定と保存先指定の例ではデータが残り、メモリ保存の例では 3 サービスとも消えていました。
[利用手順](../README.md)にも保存形式の違いと起動例を記載しました。

`--service`、`--port`、`--accessLog`、`--accountStorePath`、`--echo`、`--metrics`、`--buffers`、`--durability`、`--versioning`、Linux の `--hash-workers` は fasrite 固有の引数です。

## 第7段階　jemalloc の測定とビルド設定

Linux では `make` または `make ALLOCATOR=jemalloc` で `build/fasrite` を作れます。起動時の環境変数は不要です。`make ALLOCATOR=system` では `build/system/fasrite` を作成します。Windows と診断用のビルドでは引き続き各環境の標準の malloc を使います。

### 採用の根拠

初回の 38 条件とリンク版の再測定では 2 条件が基準を満たしました。その後、ログ処理を修正した最終版でも改善を再現できたのは 1,024 分割した Blob です。最初の再測定ではどちらも 1 秒あたりの成功要求数（RPS）が増え、応答時間の 99 パーセンタイル（p99）も短くなりました。一方でプロセスの常駐メモリ（RSS）は増えました。

| リンク版の再測定 | RPS の増加率 | 要求あたり CPU 時間の短縮率 | p99 の短縮率 | 最大 RSS の増加率 |
|---|---:|---:|---:|---:|
| メモリ保存の Blob、1,024 分割 | 30.13% | 32.08% | 27.32% | 9.29% |
| ファイル保存の Queue、`group`、8 並列 | 11.69% | 10.56% | 10.29% | 7.89% |

192 KiB を送受信した 1 万接続を閉じた後、RSS の中央値は標準版が 137,658 KiB、リンク版が 164,962 KiB でした。組ごとの増加率の中央値は 20.65% です。本文なしでも 17.41% 増えました。

### 比較方法と制約

[計測プログラム](../../../benchmarks/allocator.ts)と[集計処理](../../../benchmarks/allocator-report.ts)で標準の glibc 2.39 を A、jemalloc 5.3.0 を B としました。初回の対象は `8189f864` の同一バイナリです。B のサーバーだけに `LD_PRELOAD` を指定し、再測定では B を直接リンクした構成に切り替えました。事前にローダーの出力で `malloc` と `free` の提供元を確認し、各回ともサーバーのメモリマップを検査しました。

Linux 7.0.0-44-generic、Core i9-12900KS、GCC 13.3.0、`-O2 -g`、Node.js 24.21.0 で測定しました。サーバーを論理 CPU 2、クライアントを 4 に固定し、ログなし、転送バッファ 2、ハッシュ専用スレッドなしの条件をそろえました。毎回空の保存先で起動します。ファイル保存には `/dev/shm`（tmpfs）を使ったため、物理ディスクに書き込む環境での改善率は未確認です。ファイル保存の各回でサーバーを再起動し、保存した Blob を読み戻しました。

最初に標準版同士を 5 組測り、変動率の絶対値の 95 パーセンタイルを求めました。5 組なので最大値に当たります。次に A → B と B → A の順を交互に 10 組測りました。改善率の中央値がこの変動幅を超え、10 組中 9 組以上で改善し、再測定でも両方を満たした条件を採用の根拠としました。再測定の対象は、初回に 8 組以上改善して中央値が正だった条件と、1 万接続の 2 条件です。合計 1,340 回で要求の失敗、再試行はともに 0 件でした。

### 負荷ごとの結果

- `memory` はメモリ保存、`strict` と `group` はファイル保存です。小さな Blob、Queue、Table の操作は末尾の並列数で 512 要求を測りました。単位は RPS です。
- `fragments` は 1 MiB を末尾の数に分割した Blob の範囲取得、追記、ページの部分更新を合わせて 120 要求です。単位は RPS です。
- `get` は 64 MiB の取得 8 回、`mixed` はその間に 3 サービスへの小さな要求も送る条件です。末尾は取得の並列数、単位は MiB/s です。
- `idle` は末尾の接続数で、本文なし（`empty`）か 192 KiB（`body`）の送受信後に 150 ミリ秒待ち、全接続を閉じて 100 ミリ秒後の RSS を KiB で測りました。接続のタイムアウトは待っていません。

A と B は初回の中央値を整数に丸めた値です。改善率は各組の処理量の増加率、`idle` では RSS の削減率の中央値です。A と B の列から直接計算した比率とは異なる場合があります。改善数は 10 組中の組数で、再測定欄は改善率と改善数を示します。ダッシュは再測定していない条件です。

| 条件 | A | B | 変動幅 % | 改善率 % | 改善数 | 再測定 %（組） |
|---|---:|---:|---:|---:|---:|---:|
| `memory/blob/1` | 18656 | 19180 | 57.23 | +15.58 | 5 | — |
| `memory/blob/8` | 52725 | 53111 | 31.79 | +1.15 | 7 | — |
| `memory/blob/32` | 46615 | 53339 | 32.91 | -0.99 | 4 | — |
| `memory/queue/1` | 26944 | 27518 | 30.41 | +4.01 | 8 | +9.03（5） |
| `memory/queue/8` | 52738 | 52310 | 27.81 | -1.50 | 4 | — |
| `memory/queue/32` | 52947 | 53369 | 19.92 | +1.09 | 6 | — |
| `memory/table/1` | 26130 | 27053 | 8.93 | +5.05 | 10 | +3.54（9） |
| `memory/table/8` | 51627 | 47844 | 17.74 | -0.39 | 5 | — |
| `memory/table/32` | 51088 | 52029 | 22.21 | +1.63 | 7 | — |
| `strict/blob/1` | 21995 | 23015 | 18.65 | +8.08 | 7 | — |
| `strict/blob/8` | 40034 | 42785 | 28.65 | +6.93 | 7 | — |
| `strict/blob/32` | 40229 | 42177 | 13.69 | +5.15 | 6 | — |
| `strict/queue/1` | 21611 | 21726 | 27.81 | +1.91 | 6 | — |
| `strict/queue/8` | 37957 | 37797 | 41.72 | -0.99 | 5 | — |
| `strict/queue/32` | 38008 | 40890 | 36.91 | +6.89 | 7 | — |
| `strict/table/1` | 21571 | 21708 | 20.42 | +1.74 | 5 | — |
| `strict/table/8` | 39377 | 41982 | 40.34 | +8.63 | 8 | +21.04（6） |
| `strict/table/32` | 39793 | 42826 | 10.89 | +6.90 | 8 | +7.94（10） |
| `group/blob/1` | 22768 | 23777 | 20.30 | +4.22 | 7 | — |
| `group/blob/8` | 43786 | 49455 | 15.35 | +14.62 | 7 | — |
| `group/blob/32` | 48765 | 53262 | 11.83 | +8.91 | 9 | +6.12（5） |
| `group/queue/1` | 21394 | 22075 | 7.19 | +3.56 | 7 | — |
| `group/queue/8` | 43648 | 48701 | 6.58 | +10.27 | 9 | +11.69（10） |
| `group/queue/32` | 43983 | 50328 | 22.18 | +11.72 | 7 | — |
| `group/table/1` | 21791 | 22484 | 2.67 | +2.37 | 7 | — |
| `group/table/8` | 42036 | 46741 | 35.74 | +9.85 | 6 | — |
| `group/table/32` | 48632 | 51577 | 16.57 | +5.21 | 8 | +15.54（6） |
| `memory/fragments/1` | 20129 | 23095 | 17.38 | +7.84 | 7 | — |
| `memory/fragments/128` | 21471 | 23104 | 70.31 | +7.55 | 6 | — |
| `memory/fragments/1024` | 14773 | 19487 | 17.85 | +32.77 | 10 | +30.13（9） |
| `memory/get/1` | 1864 | 1841 | 11.37 | -0.76 | 4 | — |
| `memory/mixed/1` | 1728 | 1722 | 5.53 | -2.17 | 3 | — |
| `memory/get/4` | 1924 | 1908 | 4.71 | +0.11 | 6 | — |
| `memory/mixed/4` | 1792 | 1784 | 11.26 | +2.76 | 6 | — |
| `idle/empty/1000` | 20526 | 23548 | 0.37 | -14.86 | 0 | — |
| `idle/body/1000` | 31386 | 51572 | 39.59 | -65.11 | 0 | — |
| `idle/empty/10000` | 129680 | 152170 | 0.10 | -17.35 | 0 | -17.41（0） |
| `idle/body/10000` | 137054 | 171688 | 5.87 | -25.68 | 0 | -20.65（0） |

### 再現手順

Linux で `libjemalloc-dev`、`taskset`、十分な空きポートとファイル記述子を用意します。CPU 番号は実行環境に合わせます。既存の測定値を上書きしないよう、出力には新しいディレクトリを指定してください。

```sh
make test
make ALLOCATOR=system test
export SERVER_CPU=2 REQUESTS=512 BENCH_STORAGE=/dev/shm
export BENCH_DIR="$(mktemp -d "$PWD/build/allocator-XXXXXX")"
PHASE=noise PAIRS=5 taskset -c 4 make bench-allocator
PHASE=compare PAIRS=10 taskset -c 4 make bench-allocator
export JEMALLOC_BINARY="$PWD/build/fasrite"
export CASES='^(memory/queue/1|memory/table/1|strict/table/8|strict/table/32|group/blob/32|group/queue/8|group/table/32|memory/fragments/1024|idle/empty/10000|idle/body/10000)$'
PHASE=repeat PAIRS=10 taskset -c 4 make bench-allocator
make bench-allocator-report
```

手元では開発パッケージをユーザー用ディレクトリに展開し、初回測定で `JEMALLOC` に共有ライブラリのパスを、リンク時に `JEMALLOC_LIBS` に検索先と `-ljemalloc` を設定しました。指定したライブラリがない場合にビルドが失敗し、必要なパッケージ名を表示することも確認しました。

初回と再測定の記録は `build/plan7/measured/` にあります。`runs.tsv` には各回の応答時間、CPU 時間、RSS、混在負荷のサービス別の件数など、`summary.tsv` には指標別の中央値、最小値、最大値、改善率と判定が入ります。

### 最終版での再確認

ログ処理を修正した `5c554d70` の標準版とリンク版で 4 条件を再測定しました。1 万接続を閉じた後の RSS は本文なしで 17.44%、192 KiB の送受信後で 26.08% 増えました。後者の中央値は標準版が 136,588 KiB、リンク版が 172,036 KiB です。

RPS の改善率の中央値は 1,024 分割した Blob で 50.09%、Queue で 17.59% です。ただし、改善したのは 10 組中それぞれ 6 組、7 組で、基準の 9 組に届きませんでした。

そこで接続数の多い試験を外し、同じ CPU で標準版同士を 10 組、標準版とリンク版の比較を 20 組ずつ 2 回実施しました。Queue は 1 回の要求数を 512 から 8,192 に増やし、Blob は 120 要求のままです。改善率が変動幅を超え、かつ 20 組中 18 組以上改善することを、2 回とも満たすか調べました。

| 負荷 | 変動幅 | 1 回目の RPS 増加率 | 2 回目の RPS 増加率 | 判定 |
|---|---:|---:|---:|---|
| Blob、1,024 分割 | 5.35% | 30.95%（20 組） | 30.66%（20 組） | 2 回とも改善を再現 |
| Queue、`group`、8 並列 | 26.31% | 9.34%（18 組） | 8.90%（17 組） | 変動幅の範囲内 |

断片の多い Blob を繰り返し読み書きする場合に、jemalloc で速度が改善しました。Queue の速度改善は判断を保留します。最終版の 320 回も要求の失敗、再試行は 0 件でした。

最終版の出力先は `build/plan7/confirmed/` と `build/plan7/extended/` です。再現時は新しい `BENCH_DIR` をそれぞれ用意し、前節の `JEMALLOC_BINARY` を設定したまま実行します。

```sh
export BENCH_DIR="$(mktemp -d "$PWD/build/confirmed-XXXXXX")"
export CASES='^(group/queue/8|memory/fragments/1024|idle/empty/10000|idle/body/10000)$'
export REQUESTS=512
PHASE=noise PAIRS=5 taskset -c 4 make bench-allocator
PHASE=compare PAIRS=10 taskset -c 4 make bench-allocator
make bench-allocator-report

export BENCH_DIR="$(mktemp -d "$PWD/build/extended-XXXXXX")"
export CASES='^(group/queue/8|memory/fragments/1024)$'
export REQUESTS=8192
PHASE=noise PAIRS=10 taskset -c 4 make bench-allocator
PHASE=compare PAIRS=20 taskset -c 4 make bench-allocator
PHASE=repeat PAIRS=20 taskset -c 4 make bench-allocator
make bench-allocator-report
```

## 第8段階　全体試験と残る制約

`make clean` から実行し、[計画の全体試験](plan7-build-validation-and-cli-compatibility.md#L299-L337)に加えて `make cppcheck`、`make ALLOCATOR=jemalloc test`、`make bench-checksum` を実行しました。試験と測定は時間を分けました。

`make inventory` で公式ファイル 102 個、静的なテスト宣言 1,443 件、更新時の対象外 18 件を確認しました。`MODE=memory make compatibility-all` で 81 スイート、`MODE=file make compatibility-all` で 82 スイートを実行しました。既知の未対応と SKIP があり、両方とも make の終了コードは 2 です。`make compatibility-report` は 0 で終了しました。

両モードの JSON と集計を突き合わせ、合格した各ケースの実行先を確認しました。合計 3,476 行で比較したのは保存モード、サービス、判定、宣言元と行番号、ケース名、実行先、移植版との対応です。`tests/blob/specialnaming.test.ts` の 587 行目はタイトルに実行時のポートが入るため、記録したポートとの一致を検査し、タイトル内の該当番号だけをそろえて比較しました。過去の合格の消失、新しい失敗、未対応や SKIP の増加はありませんでした。

コンパイル時の警告は残っていません。試験時の Node.js の警告 `DEP0169` を調べたところ、固定版 Azurite の `getURLQueries` から `url.parse()` を呼ぶ処理が原因でした。Azurite の依存パッケージのインストール時にも非推奨の通知があります。外部コードの変更や警告の一括抑制は行っていません。

手元の `build/plan7/` には基準の `base/`、最終試験の `final/status` と試験別ログ、2 モードの JSON、`compatibility-cases.tsv`、`compatibility-summary.tsv`、比較結果の `verify.log` を保存しました。ログと個々の測定値は Git の管理外です。
