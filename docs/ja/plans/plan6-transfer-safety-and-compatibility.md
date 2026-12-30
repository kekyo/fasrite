# fasriteのBlob転送とAzurite互換性の改善計画（Plan6）

## 目標と実施順

[Plan5の実験](plan5-results.md#L376)ではLinuxの`splice`を使うと、C++クライアントが4接続で64 MiBのBlobを取得するときの処理量が約60%増えました。
ところが、受信側が読み終える前に保存領域を再利用すると、先のGETに別のBlobの内容が混ざりました。試作は既に取り除き、通常送信と[再利用時の回帰テスト](../../../tests/native/transfer.test.ts#L329)を残しています。
Plan6では混入の原因を調べます。次の転送方式の第一候補は[cardio 1.6.0][release]のゼロコピー送信（`IORING_OP_SEND_ZC`）です。今のストレージ構成を保ったまま、送信バッファを再利用できる時点を通知で知ることができます。
どの方式も元の内容を最後まで返せることを採用の前提とします。

メモリモードとファイルモードに共通する未対応の公式テストは234宣言です。まず既存の仕組みを使えるBlobのテストをfasriteに接続し、次に起動設定を扱います。
性能面の目標は無通信のHTTP接続が占めるメモリと追記後の保存量を減らし、書き込みの待ち時間と断片化したBlobの読み書きにかかる時間を短くすることです。

| 段階 | 課題 | 成果物 |
|---:|---|---|
| 1 | cardio 1.6.0への更新と`splice`のデータ混入 | 依存先だけを更新した比較用ビルド、最小再現プログラムとfasriteでの比較記録 |
| 2 | HTTP接続のメモリ消費 | 受信バッファを段階的に拡張する実装と接続数別の測定結果 |
| 3 | Blobのバージョン管理 | 公式テストを実サーバーで実行するアダプター |
| 4 | 環境変数と起動設定 | 本体とテストドライバーが使うC++の設定解析処理 |
| 5 | アカウント、CLI、ストレージ内部の検査 | 実行できる公式テストと移植版の追加、残る宣言ごとの対応方針 |
| 6 | Blobの先読みと更新記録の同期 | 一括投入と連結I/Oを使うfasriteの試作、従来方式との比較、復旧試験 |
| 7 | Linuxでのゼロコピー送信 | 送信バッファの所有権を保つHTTP送信処理と、部分送信や切断時の試験 |
| 8 | 大容量転送の方式選択 | 内容の一致、CPU時間、転送速度、保存コストに基づく採否 |
| 9 | 集中する書き込みとBlobの断片化 | 同期の共有、保存量、範囲取得、部分更新の改善と復旧試験 |
| 10 | 全体の検証 | Plan5、Plan6、Azuriteの比較と各段階の完了判定 |

第1段階で比較の基準にするのは、cardioを1.6.0に更新して既存のI/O経路を使う構成です。第6、7段階では1.6.0の公開APIをfasriteに一つずつ組み込み、各変更の効果を測ります。
第8段階では第1段階の再現条件で新しい送信方式も検査します。対象の操作を使えない環境でも通常送信、既存の同期方式、互換性試験を維持します。

## 比較の基準と変更の範囲

比較の出発点はPlan5をマージした`develop`（`bbe57b26`、cardio `a90ba9fd`）です。[Plan5の測定条件](plan5-results.md#L11)と同じく、C++20、GCC、[Makefile](../../../Makefile)を使います。
最初の対象はLinuxの[io_uring][uring]です。Windowsでは[I/O完了ポート（IOCP）][iocp]を使い、共通処理への影響を確認します。
[Azurite 3.38.0][azurite]のソースとテストの期待値は維持します。外部コードを`deps/`内で直接編集しません。

ファイルモードでは復旧用の更新記録をWAL（Write-Ahead Log）に追記します。既定の`strict`は要求ごとに同期し、`group`は複数の要求で同期を共有します。
どちらの設定でも本文ファイルを変更したときの同期順は本文、WALの順です。WALの同期が成功した後で変更を公開し、成功応答を返します。
メモリモードではプロセス終了後にデータを引き継ぎません。

各段階で試験か測定用プログラムを先に用意し、不具合を修正する場合は同じテストで修正前の失敗と修正後の合格を確認します。
コミットの単位は、サーバーか単体のプログラムをビルドして動作を観測できる範囲です。整合性を保てない試作や、改善が再現しない試作は取り除き、再現条件と判断の根拠を残します。

## 第1段階　cardio 1.6.0への更新とspliceの原因調査

### 依存先だけを更新した状態での確認

1. 実装開始時の最初のコミットで`deps/cardio`の参照先だけを[タグ`1.6.0`のコミット][cardio]（`4796dd839a9a7b8b46ad2f622834d44a33261c98`）に固定します。ここではfasriteの読み出し、書き込み、送信の呼び出し方を変えません。
2. 更新前後でビルド済みのオブジェクトを共有せず、LinuxとMinGWで再ビルドします。Linuxは既存の`CARDIO_WITH_LINUX_IO_URING=1`とliburingを使い、[補助関数][helpers]に必要な[`CARDIO_WITH_SUPPLEMENTAL`の既定値1][supplemental]を維持します。
3. 第10段階のネイティブ試験、両モードの公式テスト、Wineでの結果をPlan5と照合します。通常のファイルGETとWALの同期を同じ条件で測り、依存先の更新だけで生じた差を記録します。更新に伴う修正が必要な場合は別のコミットで検証します。

更新の完了条件は参照先が上記コミットと一致し、既存経路の合格を維持した状態で、以後の試作と比較する実行ファイルと測定結果を保存できることです。

### 観測した現象

Plan5で試したのはLinuxの平文HTTPで256 KiB以上のファイル区間をパイプ経由でソケットに送る方式です。
1 MiBのBlob Aをすべて`0x41`で埋め、GETの応答ヘッダーを受け取ってから、クライアントが本文を読み始めるまで60 ms待ちました。
サーバーの送信量を記録した後、Aを削除して同じ長さのBlob Bをすべて`0x42`で埋め、先のGETを最後まで読みました。

| 測定項目 | 通常送信 | `splice`の試作 |
|---|---:|---:|
| ファイルから読み出したバイト数 | 1,048,576 | 1,048,576 |
| ヘッダーなどを含む送信バイト数 | 1,049,335 | 1,049,335 |
| 読み出し回数 | 4 | 16 |
| Bの作成後の本文ファイルサイズ | 1 MiB | 1 MiB |
| Aの元の内容と一致した回数 | 4回中4回 | 4回中0回 |

[実施記録](plan5-results.md#L402)と手元の`build/plan5/reuse.mjs`、`build/plan5/6/reuse.log`、`build/plan5/splice/reuse.log`を照合しました。
最初の`0x42`は3回が先頭から196,608バイト、1回が243,200バイトの位置に現れました。記録したのは最初の混入位置で、以降の全範囲が書き換わったかは不明です。
この結果から確認できるのはGETの応答内容の不一致です。ファイルの長さと送信量だけでは、再割り当てした位置や受信側が読み終えた位置は分かりません。

### ページの共有に関する仮説

[通常送信](../../../src/storage.cpp#L991)ではファイルをfasriteのバッファに読み出し、その内容をソケットへ送ります。
Linuxのカーネルがファイルの内容をメモリ上に保持する仕組みがページキャッシュです。[`splice`][splice]ではパイプやソケットがこのページを参照できる場合があります。
Linux 7.0の[ファイルからパイプへの読み出し][file-pipe]、[パイプからソケットへの送信][pipe-socket]、[TCPの処理][tcp]にこの経路があります。
ページへの参照が残る間も、同じファイルの同じ位置へ書き込むとページの内容が変わる可能性があります。

最も可能性が高いと考えているのは次の順序です。

1. AのGETでカーネルがファイルのページを参照したまま、ソケットへの転送操作が完了します。受信側にはまだ読み出していないデータがあります。
2. GETが終了し、Aの削除が確定して最後の参照がなくなると、fasriteの[`allocation`](../../../src/storage.cpp#L43)が領域を空き一覧に戻します。
3. [本文の書き込み処理](../../../src/storage.cpp#L788)がBに同じ領域を割り当て、`00000001.dat`の同じ位置を上書きします。
4. 先に受信側へコピーされた部分にはAが残り、ページを参照していた部分からBの内容が届きます。

[`sendfile`の注意事項][sendfile]にも、受信側が読み終えるまで送信元の内容を保つ必要がある場合が記されています。
送信操作の完了、一定時間の経過、TCPの送信待ち量がゼロになったことだけで領域の再利用を許可する案は見送ります。
受信側のキューに参照が残る可能性があり、受信完了までの時間にも一律の上限を置けないためです。

### 最小再現プログラム

HTTP、SDK、fasriteの領域管理を介さずに転送できるLinux用のC++20プログラムを用意します。
本文には世代番号とファイル内の位置を判別できるパターンを入れます。照合するのは本文の長さとSHA-256です。不一致があれば位置と長さ、別世代の混入、欠落、重複を記録します。

| 実験 | 経路 | 書き込みの位置と時点 | 調べること |
|---|---|---|---|
| A | `read` → `send` | 送信操作の完了後、受信前に同じ領域 | 通常送信での対照 |
| B | ファイル → パイプ | パイプを読み出す前に同じ領域 | パイプの段階で変更が届くか |
| C | ファイル → パイプ → TCP | ソケットへの転送完了後、受信前に同じ領域 | 送信操作の完了後にも変更が届くか |
| D | Cと同じ | Cと同じ時点に同じファイルの別領域 | 位置の重なりが必要か |
| E | Cと同じ | Cと同じ時点に別のファイル | ファイルを分けると防げるか |
| F | Cと同じ | 受信完了後に同じ領域 | 書き換え時点の影響 |

受信側と送信側を制御用の通知で同期し、転送操作の完了、上書き、読み出し開始の順を固定します。
Bで使うのはパイプに収まる量です。C～Eでは受信を止めても送信操作が完了する範囲を先に測り、必要なら先頭だけを受信して対象区間を残します。
対象区間の一部だけを書き換える実験も加えます。同期版の`splice`と[io_uring版][uring-splice]を比較し、TCPではループバックを先に試します。
io_uring版ではファイルからパイプ、パイプからソケットの各操作を[単発の`submit()`][single]で実行します。第7段階の解放通知は`SEND_ZC`に渡したバッファ専用で、`splice`の送信元をいつ上書きできるかは引き続き調査が必要です。

### fasriteでの再現と切り分け

試験用ビルドで比較するのは、通常送信、`splice`と領域再利用の併用、`splice`で再利用を禁止した場合の3通りです。
ファイルを識別するinode番号、世代、オフセット、最後の参照を解放した時刻、再割り当て、上書き、クライアントの読み出しを時系列に並べます。
ファイルからパイプ、パイプからソケットの各操作で要求量、完了量、エラー、パイプの残量を記録します。

- 同じ位置の上書き時だけBが混ざり、変更した範囲が一致すれば、ページ共有の仮説を支持します。第8段階で送信元の内容を固定する方式を試します。
- 再利用を禁止しても不一致があれば、短い転送、`EAGAIN`後の再開、通常送信への切り替え位置、キャンセル時のパイプの残量を調べます。
- 受信の速さやOSによって再現しないときは条件ごとの結果を残します。原因を特定できない間は通常送信を維持します。

完了条件は混入する条件と防げる条件を区別し、最小再現とfasriteの双方で、どの操作の後にどの範囲のデータが変わるかを説明できることです。
説明がつかない結果は原因未特定として残します。

## 第2段階　HTTP接続の受信バッファ

[Plan5の無通信接続の測定](plan5-results.md#L64)では、1万接続のサーバーが使った物理メモリの最大値（最大RSS）は約671 MiBでした。
[共通のHTTP処理](../../../src/http.cpp#L164)は接続ごとに最初から64 KiBの受信バッファを確保します。1万接続分で625 MiBに相当します。

| 接続ごとの初期容量 | 1万接続分の容量の概算 |
|---:|---:|
| 64 KiB（現行） | 625 MiB |
| 16 KiB | 156 MiB |
| 8 KiB（第一候補） | 78 MiB |
| 4 KiB | 39 MiB |

表は初期バッファだけの合計です。実際のRSSには接続管理や暗号化通信（TLS）などの費用も含まれます。

1. 初期容量とヘッダー上限を分け、初期8 KiBから必要に応じて拡張します。ヘッダー上限は64 KiBのままです。Linuxの平文HTTPで大容量の本文を受信するときは[従来どおり128 KiBまで拡張](../../../src/http.cpp#L386)します。
2. 大きな要求を処理した後、待機中に容量を縮小する案を試します。次の要求の未処理データと、進行中のI/Oや本文から参照されているバッファを保護します。連続するアップロードでの再確保回数も数えます。
3. [HTTPテスト](../../../tests/native/http.test.ts)でヘッダーの分割と上限、本文との同時受信、複数要求の連続受信、TLS、切断を検査します。接続の再利用期限の通知は5秒、無通信時の回収は6秒、転送中の無通信上限は60秒を保ちます。
4. 1,000接続と1万接続で、接続直後と大容量転送後の待機時のRSS、回収時間、CPU時間を比較します。3サービスの小さな要求、大容量アップロード、512並列での接続再利用も測ります。

完了条件は1万接続でのメモリ削減量を示し、分割受信や再利用時の失敗を増やさず、小さな要求と大容量転送の性能を維持できる初期容量と縮小条件を決めることです。

## 第3段階　Blobのバージョン管理と公式テスト

### 未対応の範囲

[Plan5の互換性試験](plan5-results.md#L497)では102ファイルから1,443宣言を検出しました。一つの宣言から実行時に複数のケースが生じるため、実行したケース数と未対応の宣言数は別に集計します。

| 保存先 | 公式ケース合格 | 失敗 | SKIP | 未対応宣言 | 対象外宣言 | 移植版合格 |
|---|---:|---:|---:|---:|---:|---:|
| メモリ | 1,457 | 0 | 6 | 249 | 18 | 0 |
| ファイル | 1,472 | 0 | 6 | 234 | 18 | 5 |

`build/compatibility-cases.tsv`でソースファイルと行番号を照合すると、ファイルモードの未対応234宣言はすべてメモリモードでも未対応です。
メモリモードだけに残る15宣言は`blob/versioning.lokidb`の14件と[`blob/upgradeRegression`の同じ版での再起動][same-version]1件です。
これらは既にファイルモードで実行できています。メモリモードに永続化を追加したり、ファイルモードの合格を転記したりしません。

| 両モードに共通する未対応 | 宣言数 | 内訳 | 対応段階 |
|---|---:|---|---:|
| Blobのバージョン管理 | 43 | `lokidb` 14、`versioning.lokidb` 29 | 3 |
| 環境変数と起動設定 | 65 | `EnvironmentFunctions` 49、共通設定7、各サービス3ずつ | 4 |
| アカウントとサーバー起動 | 36 | `LokiAccountModelStore` 32、`BlobServer` 4 | 5 |
| コマンドライン（CLI）とアクセスログ | 24 | Linux実行ファイル10、Windows実行ファイル10、版表示2、ログ2 | 5 |
| ストレージとシリアライズ | 14 | ファイル4、メモリ1、起動時復旧3、不要領域の回収3、データ形式の変換3 | 5 |
| SQL | 11 | サーバー生成3、接続プール3、メタデータ保存5 | 5 |
| 実Azureとの比較 | 11 | バージョン管理の切り替えと動作比較 | 5 |
| Azuriteの製品機能と開発ツール | 30 | Telemetry 11、VS Code拡張7、ESLint 3、Mocha 1、npmスクリプト8 | 5 |
| 合計 | 234 | 同じ宣言を一度だけ集計 | |

### バージョン管理を無効にした場合

[公式テストのランナー](../../../tests/compatibility/runner/official.ts#L98)が現在、[バージョン管理用のアダプター](../../../tests/compatibility/adapter/versions.ts#L70)に接続しているのは`blob/versioning.lokidb`です。
アダプターはデータベースごとにfasriteを起動し、Node.js用のAzure Storage SDKを通して操作します。この仕組みを[`blob/lokidb.test.ts`の14宣言][loki]に広げます。

1. 作成と上書き、最新の内容、空のバージョンID、削除と再作成を検証します。SDKの応答から公式テストの型へ変換するときは、バージョンが存在しない場合と値を取得できなかった場合を区別します。
2. スナップショット、ヘッダー、タグ、アクセス階層、存在確認、プロパティ、Append BlobとPage Blobの操作を追加します。バージョン管理が無効なときに余分な履歴を作らないことも調べます。
3. [再起動を伴う1宣言][loki-restart]はファイルモードで実行します。有効時に作成したバージョンを、同じ保存先で無効に切り替えて起動した後にも取得できることを確認します。

### 既存のバージョン管理テストの残り29宣言

[残るテスト][versions]を、APIから観測できる条件、C++の内部状態が必要な条件、LokiDB固有の条件に分けます。
作成時刻をミリ秒単位で比較する場合はC++側で時刻を制御し、保存した値をドライバーから読みます。秒単位のHTTPヘッダーから欠けた精度を補いません。
一覧の継続位置、リース、コピー、不要領域を探す処理は操作前後の実データを確認します。LokiDBの索引や内部例外に依存する検査は同じ意味の検証が可能かを個別に記録します。

完了条件は最初の14宣言をファイルモードで、再起動を除く13宣言をメモリモードで実行し、残り29宣言も実行先または未対応理由を特定することです。
既存の合格を維持し、[実行先の検査](../../../tests/compatibility/runner/registration.ts#L17)でテストごとに対象の処理がfasriteに到達したことを確認します。

## 第4段階　環境変数と起動設定の65宣言

[起動処理](../../../src/main.cpp)と[アカウント設定の解析](../../../src/azure.cpp#L214)を整理し、fasrite本体と[ネイティブドライバー](../../../tests/compatibility/adapter/native.cpp)が同じC++の処理を呼び出せるようにします。
[TypeScript側](../../../tests/compatibility/adapter/native.ts)は引数、環境変数、設定ファイルの用意と、JSONで受け取った結果の型変換を担当します。

1. [公式の設定解析テスト][flags]から、`isBlobVersioningEnabled`を省略すると`false`になるケースを先に接続します。現在の`versioning_enabled()`は項目がない場合も例外を投げます。適用する設定の種類を確認し、省略、明示した`false`、`null`、不正な型を区別します。
2. `accountConfigAsJson`、`accountConfigFilePath`、複数アカウント、大文字と小文字、重複、入れ子のJSON、読み取れないファイルを含む49宣言を扱います。正常時の値と異常時の処理を確認します。
3. 共通設定7宣言、Blob、Queue、Tableの各3宣言で、コマンドラインと環境変数の優先順位、パス、OAuth、`AZURITE_SKIP_API_VERSION_CHECK`などを検査します。実サーバーを起動し、解析した設定がサービスの挙動に反映されることも確認します。

完了条件は65宣言を一つずつ追跡でき、設定解析の結果と実際の起動結果が対応することです。未接続、公式テストの失敗、未実装の設定を区別して集計します。

## 第5段階　アカウントとプロセスの試験

### fasriteの処理に接続する試験

| 対象 | 実装と確認方法 |
|---|---|
| アカウント設定32宣言とBlobServer 4宣言 | 既定値、設定の保存と再読込、起動時の設定の統合、重複、再起動、起動後の変更を順に検査します。設定を指定しない場合と、設定が空の場合も区別します。 |
| 実行ファイルとCLIの22宣言 | [Linuxの起動試験][linux-cli]を手始めに、作業ディレクトリ、ポート、データの保存先を試験ごとに分けます。実プロセスの起動オプション、標準出力、版表示、3サービスへのHTTP要求、起動失敗、終了を検査し、起動したプロセスだけを回収します。Windowsの実行ファイルも同じ観点で調べます。 |
| アクセスログ2宣言 | 実際に要求を送り、サーバーが記録したログと応答を照合します。アダプターで期待する起動メッセージやログを生成しません。 |
| ストレージとデータ変換の14宣言 | 読み書きと切断、破損した保存先からの起動、不要領域の回収（GC）中のエラー、文字列や型の変換をドライバーから検査します。Node.jsのイベントや内部オブジェクトに依存する箇所は検証できる挙動を明記します。 |

既存の[移植版の対応表](../../../tests/compatibility/runner/ported.ts)にはダウンロード切断2件、BlobとQueueの起動時復旧各1件、アカウント情報の保存1件があります。
既に検査している挙動を確認してから不足分を追加し、公式の宣言位置と移植版のテスト名を対応付けます。

### 専用の環境や製品機能が必要な52宣言

- SQLの11宣言にはSQLバックエンドや接続プール固有の操作があります。対応に必要な機能を記録し、SQLバックエンドの実装は将来の独立した課題とします。
- [実Azureとの比較11宣言][production]は公式側でも通常は実行を止めています。バージョン管理の設定を変更できる専用アカウントで、明示的に許可した場合だけ比較します。ローカルで再現した試験の結果は別に残します。
- Telemetry、VS Code拡張、JavaScriptのツールなど30宣言についてもfasriteに対応する機能があるかを記録します。Azurite固有の処理だけを実行してfasriteの合格に数えません。

### 両モードでSKIPとなる6ケース

[現在の集計処理](../../../tests/compatibility/runner/summary.ts#L41-L52)にある理由と移植版の検証範囲を照合します。
公式側の`it.skip`や実行中の`this.skip()`は保持し、個別のSDK試験やHTTP試験で確認した内容を併記します。

| 公式テスト | 件数 | 検証方法 |
|---|---:|---|
| ダウンロード切断時のNode.js内部ストリーム | 2 | 既存の移植版で、読み出し前と途中の切断後にI/Oが終わり、参照が解放されることを確認 |
| 未確定ブロックの一覧 | 1 | SDKとRESTで確定前後の一覧を比較し、既存の一覧試験が扱わない条件を追加 |
| クエリの`+` | 1 | 共有キー認証（Shared Key）で`+`、`%2B`、`%20`の署名と検索結果を比較。既存の共有アクセス署名（SAS）の試験と別に記録 |
| Premium Page Blob | 1 | Premiumアカウントとアクセス階層の前提を確認し、設定、取得、非対応時の応答を検査 |
| 平文HTTP上のTable OAuth | 1 | SDK側で送信を拒む条件と、直接HTTPで送ったときにサーバーが拒む条件を分け、既存の直接試験を補う |

完了条件は第3～5段階の変更後に、元の234宣言とメモリ固有の15宣言の行き先を追跡でき、SKIPの6ケースについて代替試験の有無と残る差を示せることです。
公式合格、移植版合格、SKIP、未対応、対象外を別に保ちます。[アップグレード関連の18宣言](../../../tests/compatibility/runner/inventory.ts#L32)だけを引き続き対象外とします。

## 第6段階　cardio 1.6.0によるBlobの先読みとWALの同期

### 公開APIの使い分け

io_uringではカーネルに投入する要求をSQE、カーネルから返る完了通知をCQEと呼びます。
以下の`io`は`cardio::io_uring`のインスタンスです。[fasriteのストレージ処理](../../../src/storage.cpp#L25)に合わせ、`fs`を`cardio::io_urings`の別名として使います。
第6段階では[複数の要求をまとめるAPI][groups]、第7段階では[送信バッファの解放を待つAPI][send-guide]を使います。

| cardio 1.6.0の公開API | 完了の扱い | fasriteでの用途 |
|---|---|---|
| [`io.submit<T>()`][submit-comment] | 1件のSQEに1件のCQE | 単発の読み出しと通常送信、`splice`の各操作 |
| [`io.submit_batch()`][batch-api] | 独立した要求をまとめ、全件完了後に投入順で結果を返す | 一括投入の比較基準 |
| [`io.submit_batch_each()`][batch-each-api] | 各要求の`promise`を投入順に返し、個別に待てる | GETで先頭の読み出しから順に送信 |
| [`io.submit_linked()`][linked-api] | 複数の要求を順に実行し、個々の結果を返す | 書き込みと同期の結果を個別に調べる試験 |
| [`fs::write_all_and_sync()`][write-sync-api] | 全量の書き込みと同期が成功すると完了 | 小さなWALの確定処理 |
| [`fs::send_zc_and_wait()`][send-wait-api] | 1回の送信とバッファの解放を待ち、送信量かエラーを返す | 通常送信と比較する最初の試作 |
| [`fs::send_zc()`][send-api] | 送信結果と解放通知を別々に待てる | 解放待ちと次の転送を並行して進める試作 |

### Blobの独立した読み出し

[現在の先読み](../../../src/storage.cpp#L1021-L1057)では連続するファイル区間を最大256 KiBまでまとめ、空いているバッファごとに[`read_at()`](../../../src/storage.cpp#L960-L977)から個別に要求を投入します。
最初に複数のバッファが空いているときと、送信後に1個ずつ空くときでは、一括投入で減らせる呼び出し回数が異なります。

1. [cardioのファイル測定例][file-bench]に沿って単発投入、`submit_batch()`の全件待ち、`submit_batch_each()`の個別待ちを同じ区間とバッファ数で比較します。投入回数と最初の本文が届くまでの時間を測ります。
2. GETでは個別待ちを第一候補とします。空いている複数のバッファに対する読み出しを、位置を指定したSQEの配列にまとめます。`auto reads = io.submit_batch_each(entries)`で投入し、本文の順に`co_await reads[i]`で結果を受け取ります。先頭がそろい次第、後続の完了を待たずに送信します。1個しか空いていないときは単発で進めます。
3. 各`io_uring_completion.result`が負ならエラーとして扱い、正で要求量に満たなければ残りだけを読みます。必要なデータが残るのに0バイトなら転送を中止します。後続区間が先に完了しても送信順を保ちます。
4. cardioがコピーするのはSQEです。各SQEが参照するバッファ、ファイル記述子、Blobの領域は該当する読み出しの完了まで保持します。切断やエラーの際も[未完了の操作を回収する処理](../../../src/storage.cpp#L838-L856)で全件を待ち、元の失敗を呼び出し元へ返します。

### 連結した書き込みと同期

[現在の保存処理](../../../src/storage.cpp#L411-L425)は最大1 MiBずつ書き込み、すべて書き終えた後に`fsync`を投入します。
小さなWALでは[書き込みと同期を連結][linked]することで、途中のコルーチン再開と再投入を省けます。
fasrite本体で最初に試すのは[現在のファイル位置から全量を書いて同期する補助関数][write-sync-guide]です。

```cpp
co_await fs::write_all_and_sync(io, fd, bytes);
```

1. [同期の測定プログラム](../../../benchmarks/sync.cpp#L48-L96)はオフセットを明示して上書き、追記、ファイル拡張を比較しています。この試験では`submit_linked()`に書き込みと`fsync`を渡し、各結果を検査します。先行処理の失敗や短い書き込みで後続が`-ECANCELED`となる場合も、既に書けた量を残します。
2. WALと同じく現在位置から連続して書く試験を加え、従来方式と`write_all_and_sync()`を比較します。完了まで元のバイト列とファイル記述子を保持し、ほかの操作がファイル位置を変更しないようにします。[WALの切り替え](../../../src/storage.cpp#L593-L619)をまたいで旧ファイルへの書き込みが残らないことも検査します。
3. [更新の確定処理](../../../src/storage.cpp#L1278-L1303)ではLinuxで同期が必要な小さなWALに絞って適用します。同期フラグは既定の0で、本文の同期、WALの書き込みと同期、変更の公開の順を維持します。空の入力でも同期するため、同期を要求しない呼び出しや、明示した位置への本文の書き込みは従来のままです。
4. 一部だけ書けた場合は補助関数が残りを書き、全量を書き終えてから同期します。書き込みが進まない場合や再開位置を特定できない場合、同期失敗やキャンセルで処理が中断した場合も、それまでに書いたデータが残り得ます。成功応答もWAL全体の再送も行わず、再起動後の内容と二重適用の有無を調べます。

### 一括投入と連結I/Oの失敗時の扱い

[1.6.0の共通条件][group-rules]に従い、各SQEが1件のCQEを返す操作だけをまとめます。`user_data`と`IOSQE_IO_LINK`の設定はcardioに任せ、成功時の通知を省くフラグは付けません。
連結する要求は[同じ投入単位][enter]に収めます。複数の通知があり得る`SEND_ZC`には第7段階の専用APIを使います。

- 要求全体がキューに収まらない場合は投入前に`EBUSY`となります。投入前の失敗を確認できる場合に限り、別の方法で同じ要求を投入できます。
- 一部だけ受理された場合は、受理済みの結果と未受理分の`-ECANCELED`が返ります。要求ごとに転送量とエラーを照合し、受理済みの処理を重複させません。
- SQE配列にキャンセル信号を添えて、投入前の`canceled_exception`と投入後の取り消しを試します。投入後は取り消せるとは限らないため、成功した操作を含めて完了を回収します。

[cardioの単体試験][file-tests]で扱う投入失敗や短い書き込みを参考に、fasriteではGETの順序、WALの内容、成功応答の時点、復旧結果を検証します。
[従来の障害注入](../../../tests/native/durability.test.ts#L154-L192)で使う`journal-write`と`journal-sync`は引き続き検査対象です。連結経路でも書き込み成功後の同期失敗を再現し、投入前の失敗と区別して記録します。

### 短縮できる時間

[Plan5の512並列の測定](plan5-results.md#L312)では、`strict`の処理量は138～152要求/秒、応答時間を短い順に並べた99%の位置の値（p99）は3.41～3.89秒でした。
表の書き込みと同期は要求あたりの平均時間、右端は計測時間のうちWALの同期に費やした割合です。

| 操作 | WAL書き込み | WAL同期 | 同期の割合 |
|---|---:|---:|---:|
| Blob PUT | 300 µs | 6,188 µs | 93.8% |
| Queue Send | 440 µs | 6,233 µs | 92.0% |
| Table 10行の一括更新 | 662 µs | 6,264 µs | 86.4% |

連結によってディスクの同期時間自体は短縮できません。両方式の比較項目は投入回数、CPU時間、書き込み開始から同期完了までの時間、WAL同期の回数です。
従来方式では書き込みと同期の内訳、完了から次の投入までの時間も測ります。連結時に内訳を観測できない場合は所要時間の合計だけを記録します。
同じNVMeでの再測定に加え、利用できれば高速な別の物理ディスクや独立した複数のファイルでも比較します。RAMディスクで比較するのは投入処理だけです。

完了条件は単発、一括、連結の違いを単体で測定でき、キューの空き不足、短い書き込み、同期失敗、キャンセル、異常終了を再現できることです。
失敗時に成功を返さず、再起動後の欠落や二重適用がなく、短縮できた時間を説明できる場合にfasriteへの採用を判断します。

## 第7段階　cardio 1.6.0によるBlobのゼロコピー送信

### ストレージとHTTP送信の間で保持するデータ

[`IORING_OP_SEND_ZC`][send-zc]は利用者が用意したバッファからソケットへ送る際のコピーを省ける操作です。送信量が分かった後もカーネルが送信元を参照する場合があります。
cardio 1.6.0は[必要な通知が届くまで操作を保持][complete-impl]し、[バッファを再利用できる時点][send-guide]を呼び出し側に知らせます。

現在の[`transfer_slot`](../../../src/storage.cpp#L838-L849)は読み出し用の文字列を持ち、[`response_writer::write`](../../../src/http.h#L75-L85)は所有権を持たない`string_view`を受け取ります。
送信量を受け取った直後に同じ文字列を次の読み出しで上書きすると、カーネルが参照中のデータを変更するおそれがあります。

1. [Linuxの平文HTTPの応答処理](../../../src/http.cpp#L511-L520)に、ファイルGET用のバッファを保持する`std::shared_ptr`と送信範囲を渡せる経路を加えます。HTTP側では両者を[`cardio::io_urings::send_buffer`][send-buffer]にまとめます。本文をコピーせずに所有権を共有し、解放まで内容とアドレスを変えません。
2. 最初に[`send_zc_and_wait()`][send-wait-api]を使います。1回の呼び出しで送れた量またはエラーを受け取る時点で、その操作による参照は終了しています。部分送信のときは残りの範囲だけを続けて送ります。
3. 次に[`send_zc()`][send-api]で`sent()`と`released()`を別々に待ちます。送信量が確定すれば送信順を保って別のバッファの処理を進め、元のバッファを次の読み出しに使う前に解放を待ちます。どちらの結果を待つ間も`send_zc_operation`を保持します。

### 送信結果と解放通知

次は1回の送信でエラーが起きても解放通知を回収する例です。`owner`は送信元を保持する共有ポインター、`remaining`はその中の未送信部分を指す`std::span<const std::byte>`です。第6引数を`true`にすると対応環境では`IORING_SEND_ZC_REPORT_USAGE`でコピーの有無を確認できます。

```cpp
auto operation = cardio::io_urings::send_zc(
    io, socket.fd, {owner, remaining}, {}, MSG_NOSIGNAL, true);
std::exception_ptr failure;
std::size_t count = 0;
try {
    count = co_await operation.sent();
} catch (...) {
    failure = std::current_exception();
}
auto usage = co_await operation.released();
if (failure) std::rethrow_exception(failure);
```

| カーネルの通知 | cardioの動作とfasriteの確認点 |
|---|---|
| 通常完了で`IORING_CQE_F_MORE`なし | 後続のCQEを待たずに両方の結果が得られる |
| 通常完了で`IORING_CQE_F_MORE`あり | `sent()`が完了しても解放までは書き換えや再確保をしない。送信エラー時も解放を待つ |
| `IORING_CQE_F_NOTIF`付きの後続通知 | `released()`で再利用可能と分かる。通知の結果値を送信量に加えない |

[カーネルの通知の処理][send-state]はcardioに任せ、fasriteは`sent()`と`released()`の結果を検査します。
`released()`の完了が保証するのは、その送信で使ったバッファを再利用できることです。相手の受信完了や`splice`で送ったファイル領域の再利用は保証されません。

### 部分送信と通常送信への切り替え

- 送信量が正で未送信量以下であることを確かめ、`remaining.subspan(count)`に進みます。同じ所有者を参照する複数の送信があれば、すべて解放されるまで領域を再利用しません。非空の要求で進捗がない場合や範囲を超える結果は異常として扱います。
- 非対応時の切り替えはfasriteが判断します。[cardioの測定例][send-bench]を参考に、`EOPNOTSUPP`などで未対応と判定でき、送信済みの範囲も確定している場合に限り、未送信部分を[通常送信](../../../src/http.cpp#L342-L362)で続けます。引数不備、切断、キャンセル、送信量が不明な失敗では本文を再送しません。
- 読み出し中、送信中、解放待ちの256 KiBのバッファを合わせて既定の2個または比較用の4個に収めます。低速受信時は空きができるまで読み出しを止めます。正常終了時と中断時の両方で読み出しと解放を待ち、終了にかかる時間も測ります。
- [cardioの送信試験][send-tests]を参考に、1件と2件の完了、部分送信後の切り替え、送信とキャンセルの競合、切断、終了時の回収を検査します。操作を破棄した後もcardioが必要な通知を回収するため、破棄をバッファの解放とみなしません。

コピー報告を有効にした測定では[`send_zc_usage`][usage]の`zero_copy`、`copied`、`unknown`を操作ごとに数えます。`copied`には一部だけのコピーも含まれます。報告がない`unknown`や通常送信に切り替えた回数は、コピーを省けた件数に含めません。
[ループバックでコピーが発生する場合][loopback]を考慮し、ローカル接続と別ホスト間を分けて、解放待ち時間、最大保持量、CPU時間、処理量を比較します。

完了条件は送信結果と再利用可能な時点を区別し、低速受信や中断を繰り返しても保持量が上限内に収まり、終了後に全バッファを回収できることです。
通常送信への切り替え時にも、本文の重複や欠落がないことを確認します。

### 1.6.0での測定と今後の候補

[1.6.0の操作検索][lookup]は一覧を先頭から調べる方式です。未完了操作数による検索時間の違いを[cardio付属の測定プログラム][lookup-bench]で確認します。
fasriteでは公開APIだけを使い、検索時間が支配的な場合は識別子から直接検索する案をcardio側の改善候補として記録します。
登録済みバッファ、1回の投入で複数の接続や受信を扱うmultishot accept/recvは[1.6.0の対応範囲外][single]です。将来の検討項目に残します。

## 第8段階　大容量Blobの転送方式

### 安全に比較できる方式

| 候補 | 送信元を保護する方法 | 検証する費用と制約 |
|---|---|---|
| 通常送信 | 現在の読み出しと送信を維持 | 全環境の比較基準 |
| `read`と`send_zc_and_wait()` | 送信ごとに解放を待つ | 通常送信に対するCPU時間と待ち時間の差 |
| `read`と`send_zc()` | 解放待ちの間に別のバッファで転送を進める | コピー報告の内訳、解放待ちの容量、CPU時間 |
| 大容量Blob専用ファイルと`splice` | 上書き時は必ず新しいファイルを作り、旧ファイルの内容を固定 | ファイル数、作成と削除、復旧、保存量 |
| 世代ごとの追記専用ファイルと`splice` | 公開済みの範囲を書き換えず、世代単位で回収 | 有効な範囲の移動、GC、復旧の費用 |

第1段階でページ共有の仮説を支持する結果が得られたら、まず大容量Blob専用ファイルを試します。
小さなBlobは従来の`blob/extents/00000001.dat`などで空き領域を再利用し、大きなBlobは`blob/objects/00000001.dat`などに分ける案です。
上書きは別のinodeを持つ新しいファイルへ行い、本文と参照先の変更を順に永続化します。
進行中のGET、スナップショット、過去のバージョンから旧ファイルへの参照がなくなったら、ファイル単位で削除します。旧ファイルの上書き、切り詰め、穴開けによる領域の再利用は禁止します。
再起動後やGC中にもこの条件を守れるかを調べます。ファイル数が問題になる場合は、世代ごとの追記専用ファイルを比較します。

### Plan5での効果と再測定

[Plan5の試作](plan5-results.md#L376)は64 MiBのファイルGETを4バッファ、各回24要求で4回測りました。C++は受信側の処理を抑えた比較用クライアントです。

| 受信側と接続数 | 通常送信（MiB/s） | `splice`（MiB/s） | 増減率の概算 | サーバーCPU時間（ms/要求） |
|---|---:|---:|---:|---:|
| C++・1接続 | 5,550 | 6,794 | +22% | 11.46 → 9.58 |
| C++・4接続 | 6,625 | 10,581 | +60% | 9.79 → 6.04 |
| SDK・1接続 | 1,711 | 1,683 | −2% | 12.08 → 7.50 |
| SDK・4接続 | 1,878 | 2,037 | +8% | 12.29 → 7.08 |

SDKの1接続では1、8、64 MiBのすべてで処理量が下がりました。64 MiBではサーバーのCPU時間が短くなり、4接続では本文の先頭が届くまでの時間が3.48 msから4.31 msに延びました。
処理量、CPU時間、最初の本文が届くまでの時間は別々に評価します。

[Plan5最終版の通常送信](plan5-results.md#L419)では、64 MiB、1接続、既定の2バッファでPlan3に比べてC++は2.5%、SDKは4.7%上回りました。
4バッファのSDKは1接続でPlan3比0.4%減、Plan4比4.3%減です。4接続でもPlan3比1.2%減でした。測定のばらつきがあり、原因は特定できていません。
2バッファ、1接続で読み出し待ちは約0.05 ms、SDKへの送信中は27.40 msでした。既定の2個を保ち、部分送信、受信側の処理時間、先読み済みのデータが送信を待つ時間を調べます。

1. 第6段階の先読み方式を固定して通常送信と第7段階の2方式を比較し、次に先読みと送信の組み合わせを調べます。1、8、64 MiBのファイルGETをSDKとC++で1接続、4接続、2バッファ、4バッファに分けます。低速受信、単一区間、隣接区間、分散区間、短いRange GETも試します。
2. 各方式で第1段階の再利用、上書き、削除、切断、スナップショット、再起動を検査します。1 MiB、64 MiB、1 GiBで長さとSHA-256の一致を確認します。TLS、Windows、未対応環境、小さな範囲では通常送信を使います。
3. 大容量GETとBlob、Queue、Tableの小さな要求を重ねて、待ち時間と最大RSSを比較します。転送の途中で通常送信に戻す場合は、既に送信した量だけを除いて再開します。

完了条件は各方式の安全性と効果を同じ条件で比較し、採用する環境とサイズを示すことです。
元の内容を保つ仕組みを説明でき、1接続と混在時の性能を維持した上で、複数接続の処理量かCPU時間の改善を再現できる方式だけを採用します。
安全性に疑問が残る場合は通常送信を維持します。

## 第9段階　書き込みの待ち時間とBlobの保存量

### QueueとTableの同期の共有

[Plan5でのAzuriteとの比較](plan5-results.md#L463)では、ファイルモード、8並列、各256要求で次の差がありました。RPSは1秒あたりの成功要求数です。

| 操作 | Azurite（RPS） | fasriteの`group`（RPS） | 処理量の比 | p99（ms、Azurite → fasrite） |
|---|---:|---:|---:|---:|
| Queue Receive | 1,242 | 577 | 0.465倍 | 8.85 → 26.19 |
| Queue Delete message | 3,837 | 609 | 0.159倍 | 5.40 → 20.53 |
| Table 10行の一括更新 | 2,240 | 579 | 0.259倍 | 6.52 → 22.53 |

Queueの受信もメッセージの可視性を変更するため、永続化の対象です。fasriteは受信、削除、一括更新をWALに記録し、`group`でも同期後に成功を返します。
Azuriteには[メタデータを定期保存する処理][azurite-save]があります。成功応答時点での保存条件を併記し、同期時間とサービス固有の処理時間を分けて調べます。
[混在負荷](plan5-results.md#L446)ではファイルモードのQueueの送信・受信・削除を1組としたp99がPlan4の30.89 msからPlan5の32.39 msに延びました。

1. [現行のグループ処理](../../../src/storage.cpp#L1189)は待ち行列にある要求を最大64件までまとめ、記録量と準備時間でも区切ります。新しい要求の到着は待ちません。グループごとの件数、終了理由、待ち行列での時間、準備時間、同期時間を測ります。
2. 現行方式、短い固定時間だけ次の要求を待つ方式、待機件数と直近の同期時間に応じて待ち時間を変える方式を比較します。1、8、32、128、512並列で、単独の要求を遅らせる費用と同期の共有による効果を調べます。
3. 直前の同期中に次の要求で独立して進められる処理を計測します。[Plan5の先行処理の試作](plan5-results.md#L296)ではTableの確定準備を177 µsから142 µsに短縮しても、同期に約6,300 µsかかりました。改善の余地がある処理だけを先に進め、更新条件の再確認と確定順を維持します。
4. 大容量GETの有無でサービスごとの待ち時間を比べます。短い要求が長く待つ場合は、一度に進める処理量を調整し、ほかの要求にも処理の機会を確保します。第6段階の`write_all_and_sync()`の効果はグループの条件を固定して別に測ります。

Plan5の512並列では同期を共有すると要求ごとに同期する方式の13.1～22.5倍の処理量が得られました。既定の`strict`を保ち、高並列での推奨設定は`--durability group`とします。
単独時と混在時のp99、処理量、同期回数を示し、[同期失敗](../../../tests/native/durability.test.ts)と[同時更新](../../../tests/native/group.test.ts)の試験で確定順と一括更新の整合性を確認して採否を決めます。

### 小容量追記後の保存量

[Plan5の512バイト、4並列の追記](plan5-results.md#L224)では、処理量が`strict`で35～37%、`group`で54～56%増えました。
測定直後のWALと本文ファイルの長さの合計は従来の約1.57倍でした。本文ファイルに移したデータが旧WALにも残るためです。定常時のディスク使用量はまだ分かりません。

1. 現在は1回1 KiB以下の追記をWALに含めます。本文ファイルへ移す目安はBlobごとの累積64 KiBと、管理情報を含むサーバー全体の見積もり64 MiBです。各上限の前後で、移動した量と復旧に必要な量を区別して測ります。
2. 復旧の起点となる状態を保存する処理をチェックポイントと呼びます。現在の512更新または4 MiBという切り替え条件で、複数回のチェックポイントをまたぐ長時間試験を行います。追記先を一つに集中する場合と分散する場合、スナップショットの有無を比べます。
3. ファイルの論理サイズ、実際の割り当て量、書き込み量、ピーク時と回収後の使用量、復旧時間を別々に記録します。WALに含める上限を調整する案と、移動済みの本文の割合に応じてチェックポイントを開始する案を個別に評価します。
4. [追記](../../../tests/native/append.test.ts)と[チェックポイント](../../../tests/native/checkpoint.test.ts)の障害試験で、本文書き込み直後、本文同期後、WAL同期後、世代切り替え、復旧用データの公開、旧世代の廃棄の前後で中断します。新しい参照先から復旧できるまで古い記録を残します。

### 断片化したBlobの範囲取得と部分更新

[Plan5で1 MiBを128分割した測定](plan5-results.md#L183-L190)では、メモリモードで次の低下がありました。各操作500要求の短い測定なので、まず同じ初期状態から繰り返します。

| 操作 | 変更前（RPS） | 変更後（RPS） |
|---|---:|---:|
| Block Blob末尾512バイトのGET | 7,432 | 7,013 |
| Append Blobへの512バイトの追記 | 9,517 | 8,037 |
| Page Blobの512バイトの部分更新 | 9,116 | 7,775 |

[領域管理の単体測定](../../../benchmarks/extents.cpp)と[HTTP経由の測定](../../../benchmarks/fragments.ts)で1、128、1,024分割を比較します。
測定項目は論理位置から保存領域を探す時間、索引のコピー量、参照カウントの増減、隣接領域の統合にかかる時間、メモリの確保回数です。
検索時間が長ければ末尾位置のキャッシュや累積オフセットの索引を、更新時のコピーが多ければ変更部分だけを複製する構造を試します。
既存の[領域索引](../../../src/extents.cpp)との違いを示し、スナップショット、過去のバージョン、処理中のGETが元の内容を返すことを確認します。

第9段階の完了条件は各試作の効果を分けて測り、同期の共有、保存量、範囲取得、部分更新ごとに採否を判断できることです。
成功応答済みの変更を順序どおり復旧でき、同じ更新を二重に反映しないことを確認します。低下を再現できない条件も測定回数と各回の値を残します。

## 第10段階　総合評価

### 互換性と実行環境

各段階で該当する試験を実行します。次のコマンドは最終版でリポジトリのルートから実行する試験の一式です。
3分を超える見込みの処理はログと終了状態を保存し、タイマーで完了を確認します。同じポートを使う試験は順番に実行します。

```sh
make test
make inventory
MODE=memory make compatibility-all
MODE=file make compatibility-all
make compatibility-report
make windows
make test-wine
```

- Plan5では未対応とSKIPが残るため`compatibility-all`は両モードで終了コード2、`compatibility-report`は0でした。片方のモードの結果にかかわらず、もう一方と集計も実行します。
- `build/compatibility-cases.tsv`と`build/compatibility-summary.tsv`を保存し、元の宣言位置、実行時のケース名、実行先、公式と移植版の結果を照合します。新たな失敗、消えたケース、未対応への逆戻りを調べます。
- Plan5のネイティブ試験はLinuxで108件合格、MinGWでのWindows向けビルドは成功、Wineで74件合格、34件SKIPでした。Windows実機は未検証です。IOCPの完了と切断、Windows向けの障害注入、異常終了後の復旧、公式互換性試験を実機で確認します。Wineで扱えない条件は利用できる実機で`agent-rover`を使う計画です。
- 同じNVMe上のディレクトリを分けた試験と別の物理ディスクを使った試験を区別します。プロセスの異常終了、障害注入、実機の電源断は別々に記録します。電源断の検証は専用の試験環境が利用できる場合に限り、実施できなければ未検証とします。

### cardio単体とfasriteの性能比較

第1段階の参照更新後に、Linuxで[cardio 1.6.0付属のベンチマーク][bench-target]を実行します。
最初のコマンドで操作の検索、ファイルI/O、TCPを測り、次のコマンドではfasriteの読み出し単位と同じ256 KiBで[TCPの3方式][bench-tcp]を比べます。生成物の保存先はfasrite側の`build/plan6/`です。

```sh
make -C deps/cardio bench-io-uring BUILD_DIR="$PWD/build/plan6/cardio"
make -C deps/cardio bench-io-uring BUILD_DIR="$PWD/build/plan6/cardio" BENCH_ARGS="50 262144 tcp"
```

cardio単体の測定にはHTTP処理やfasriteの保存処理が含まれません。単体での投入回数、コピー報告、解放待ち時間を、第6～8段階の実サーバーで観測した差と照合します。

[Plan5の再測定手順](plan5-results.md#L531)から比較に使うコマンドを示します。第1、2、6、7段階で追加する測定プログラムの実行方法も、各段階の結果と一緒に記録します。

```sh
make bench-extents
SYNC_DIR=build SYNC_BYTES=1024 SYNC_REQUESTS=128 make bench-sync
MODE=file CLIENTS=1 REQUESTS=24 BYTES=67108864 TARGET=fasrite BUFFERS=2 REPEATS=2 make bench-get
MODE=file CLIENTS=4 REQUESTS=24 BYTES=67108864 TARGET=fasrite BUFFERS=4 REPEATS=2 make bench-get
MODE=file CLIENTS=1 REQUESTS=12 BYTES=67108864 TARGET=both BUFFERS=4 REPEATS=2 make bench-get
MODE=memory CLIENTS=4 REQUESTS=500 BYTES=1048576 FRAGMENTS=1,128,1024 METRICS=1 make bench-fragments
MODE=file CLIENTS=4 REQUESTS=512 APPEND_ONLY=1 FRAGMENTS=64 APPEND_TARGETS=4 SNAPSHOT=1 DURABILITY=group METRICS=1 make bench-fragments
MODE=file SERVICE=table CLIENTS=512 REQUESTS=1024 BATCH=10 DURABILITY=strict WARMUP=reconnect METRICS=1 TRACE_HTTP=1 make bench-writes
MODE=file DURATION_MS=2500 LOADS=idle,get BUFFERS=2 make bench-mixed
MODE=file CLIENTS=8 REQUESTS=256 SIZES=1024 MESSAGE_BYTES=1024 ROWS=1000 BATCH=10 DURABILITY=group make bench-compare
make bench-stream
```

1. Plan5、cardioだけを1.6.0に更新した時点、各機能の導入前後を区別します。同じホストでCPUの割り当て、ビルド条件、保存先、ページキャッシュの状態をそろえます。変更前と変更後の実行順を入れ替えて繰り返し、互換性試験と時間を分けます。
2. 速度の測定と`METRICS=1`による内訳の調査を分けます。書き込みでは準備中と測定中の失敗や再試行を別々に数えます。並行するI/Oの待ち時間は重なるため、合計値を転送時間として扱いません。
3. 各回の値、中央値、最小・最大、応答時間の50、95、99パーセンタイル、サーバーとクライアントのCPU時間、最大RSSを記録します。処理量の改善率は`(変更後 / 変更前 - 1) × 100%`、応答時間の短縮率は`(1 - 変更後 / 変更前) × 100%`です。失敗を含む回は改善率の計算から除き、失敗件数を残します。
4. `build/plan6/`以下に各回のコマンド、fasriteとcardioのリビジョン、OS、カーネル、liburing、CPUの割り当て、保存先、実際に使ったI/O方式、ログ、終了状態を保存します。`BENCH_DIR`を指定する場合は毎回新しいディレクトリを使います。

## Plan6の完了判定

| 観点 | 実施結果と照合する条件 |
|---|---|
| データ混入 | 最小再現とfasriteで、領域の再利用と部分送信の影響を切り分けた。原因の特定と仮説のまま残る点を区別した |
| HTTP | 1万接続のRSSと実際の削減量を示し、ヘッダー上限、転送中の内容、接続の再利用と回収を検証した |
| 公式テスト | 既存の合格を維持し、新たな失敗がない。追加した公式ケースと移植版、残る未対応、SKIP、対象外を宣言位置から追跡できる |
| cardio 1.6.0 | `deps/cardio`を`4796dd83`に固定し、依存先の更新だけによる変化を測った。先読みの全件待ちと個別待ち、WALの連結同期、送信と解放を待つ2方式を比較し、部分完了、失敗、キャンセル、解放を検査した |
| 大容量GET | 元の内容の保持と終了時の解放を確認し、SDKとC++の1接続、4接続、混在負荷で各方式の採否を決めた |
| 永続化 | 同期を共有する効果、追記後の保存量、復旧、断片化の影響を示し、成功応答時の保証を維持した |
| 実行環境 | Linux、Windows向けビルド、Wine、Windows実機、別の物理ディスク、電源断について実施済みと未検証を区別した |

最終版の実施記録で各段階の完了条件とこの表を照合し、採用と見送りの理由、未達の目標、未検証の環境を明記します。
アップグレードを除く公式テストの全件合格は[移植計画](plan1-port-azurite.md)の最終目標です。未対応やSKIPが残る間は全件合格とは判定しません。

[azurite]: https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d
[release]: https://github.com/kekyo/cardio/releases/tag/1.6.0
[cardio]: https://github.com/kekyo/cardio/tree/4796dd839a9a7b8b46ad2f622834d44a33261c98
[uring]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/linux-io-uring.md
[iocp]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/win32.md#L117-L145
[helpers]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/helpers-and-primitives.md#L7-L25
[supplemental]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L33-L35
[single]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/linux-io-uring.md#L183-L221
[splice]: https://man7.org/linux/man-pages/man2/splice.2.html#NOTES
[file-pipe]: https://github.com/torvalds/linux/blob/v7.0/mm/filemap.c#L2848-L2866
[pipe-socket]: https://github.com/torvalds/linux/blob/v7.0/fs/splice.c#L828-L844
[tcp]: https://github.com/torvalds/linux/blob/v7.0/net/ipv4/tcp.c#L1297-L1307
[sendfile]: https://man7.org/linux/man-pages/man2/sendfile.2.html#NOTES
[uring-splice]: https://man7.org/linux/man-pages/man3/io_uring_prep_splice.3.html
[same-version]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/upgradeRegression.test.ts#L335
[loki]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/lokidb.test.ts
[loki-restart]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/lokidb.test.ts#L128
[versions]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/versioning.lokidb.test.ts
[flags]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/common/EnvironmentFunctions.test.ts#L317
[linux-cli]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/linuxbinary.test.ts#L65-L134
[production]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/apis/versioning.production.parity.test.ts#L82
[groups]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/linux-io-uring.md#L91-L148
[group-rules]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/linux-io-uring.md#L142-L148
[write-sync-guide]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/linux-io-uring.md#L121-L140
[send-guide]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/linux-io-uring.md#L150-L181
[submit-comment]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L10667-L10685
[batch-api]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L10575-L10604
[batch-each-api]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L10606-L10616
[linked-api]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L10637-L10665
[write-sync-api]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L14404-L14438
[send-buffer]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L13739-L13769
[send-wait-api]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L13873-L13889
[send-api]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L13814-L13871
[usage]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L540-L548
[send-state]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L2413-L2431
[complete-impl]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L2547-L2576
[lookup]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/include/cardio.h#L2509-L2512
[file-tests]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/tests/cardio_io_uring_test.cpp#L483-L797
[send-tests]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/tests/cardio_io_uring_test.cpp#L822-L1064
[bench-target]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/Makefile#L255-L260
[lookup-bench]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/benchmarks/io_uring.cpp#L75-L91
[file-bench]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/benchmarks/io_uring.cpp#L110-L161
[send-bench]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/benchmarks/io_uring.cpp#L191-L241
[bench-tcp]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/benchmarks/io_uring.cpp#L248-L289
[linked]: https://man7.org/linux/man-pages/man7/io_uring_linked_requests.7.html
[enter]: https://man7.org/linux/man-pages/man2/io_uring_enter.2.html
[send-zc]: https://man7.org/linux/man-pages/man3/io_uring_prep_send_zc.3.html
[loopback]: https://docs.kernel.org/networking/msg_zerocopy.html#loopback
[azurite-save]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/persistence/LokiBlobMetadataStore.ts#L153-L154
