# fasriteの実装計画

## 移植の目的

fasriteは、Azure Storageのローカルエミュレーター[Azurite](https://github.com/Azure/Azurite)をC++20でネイティブコードに移植するプロジェクトです。
最初にLinuxでファイルなどを保存するBlobを動かします。
次にメッセージをやり取りするQueueと、構造化データを格納するTableを移植します。
WindowsでもHTTP処理と各サービスの実装を共用する方針です。

互換性の目標は、Azuriteの公式テストをすべてfasriteに対して実行し、全件に合格することです。
両サーバーに同じ負荷をかけ、操作ごとに処理量と応答時間の改善度を測ります。
現時点では性能を測定していません。

### 比較対象と依存コードの配置

調査対象は[Azurite 3.38.0のコミット`b84d407`](https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d)です。
このコミットをGitサブモジュールとして`deps/azurite/`に固定します。
公式テストとベンチマークの比較対象には、同じコミットを使います。

サブモジュール内のソースやテストは変更しません。
サーバーの起動や接続先の切り替えは、fasrite側のテストコードで行います。
参照先を更新するときは、テストの増減と比較結果の変化を記録します。

## HTTP要求の受信方式

ビルドに使うのはGCCの`gcc`、`g++`とMakefileです。
非同期I/Oには[cardio](https://github.com/kekyo/cardio/tree/a90ba9fdd8c7d611af22eefc86b9c17d613bfd9f)を使います。
HTTP/1.1の要求解析には[llhttp](https://github.com/nodejs/llhttp)を採用し、応答はfasriteで組み立てます。

### 候補の比較

ソケットの入出力は4案ともcardioで扱う前提です。
依存関係と実装量は、HTTP処理を追加する際の見積もりです。

| 方式 | 追加の依存関係 | 実装量 | 選定理由と注意点 |
|---|---|---|---|
| llhttp | 小 | 中 | Node.jsと同じパーサーを使える。分割受信とチャンク形式に対応し、ヘッダーの解析後に一時停止できる。応答の生成と接続の管理はfasriteが担う |
| [Boost.Beast](https://www.boost.org/doc/libs/latest/libs/beast/doc/html/beast/using_http/buffer_oriented_parsing.html) | 大 | 小〜中 | パーサーと[応答の生成機能](https://www.boost.org/doc/libs/latest/libs/beast/doc/html/beast/using_http/buffer_oriented_serializing.html)をAsioのイベントループから独立して使える。Boostのビルド負荷が増え、Blobでは要求本文の既定上限1MBの見直しも必要になる |
| [picohttpparser](https://github.com/h2o/picohttpparser) | 非常に小 | 大 | 受信バッファを直接参照できる。本文の長さや要求の境界を判定し、接続を再利用する処理を自前で管理する |
| 独自パーサー | なし | 非常に大 | Azure Storageに特化できる。不正な要求や分割受信、メッセージの境界に関する検証範囲が最も広い |

[Node.jsのHTTP実装](https://github.com/nodejs/node/blob/v24.x/src/node_http_parser.cc)と同じパーサーを選ぶと、要求の解釈をAzuriteに合わせやすくなります。
llhttpはソケットを管理せず、[Tableに必要な`MERGE`メソッド](https://github.com/nodejs/llhttp/blob/release/v9.4.3/include/llhttp.h#L164)にも対応しています。
ただし、Node.jsが解析後に行うヘッダーの処理は別途検証が必要です。
将来、ヘッダー解析に時間がかかると判明した場合は、同じ入力でpicohttpparserと比較します。

### 3サービスで共用する部分

Azuriteの[Blob](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/generated/IRequest.ts)、[Queue](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/queue/generated/IRequest.ts)、[Table](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/table/generated/IRequest.ts)の要求インターフェイス`IRequest`は同じ定義です。
fasriteではサービスごとにポートを開き、共通のHTTPサーバーに各サービスの要求処理関数を渡します。

| サービス | 既定ポート | サービスごとに実装する処理 |
|---|---:|---|
| Blob | 10000 | コンテナー、Block Blob、Page Blob、Append Blob、範囲指定、リース、スナップショット、バージョン管理、バッチ |
| Queue | 10001 | キューとメッセージの操作、取得後にほかのクライアントから見えなくなる時間（Visibility Timeout）、更新や削除に使う受領証（Pop Receipt） |
| Table | 10002 | エンティティ、ODataのクエリ、`MERGE`、バッチとトランザクション |

OSごとにソケット操作を実装し、TCP接続、TLSによる暗号化、切断、キャンセルを共通のインターフェイスで扱います。
HTTP層の担当は要求と応答の境界、接続の再利用、タイムアウトです。
チャンク形式の転送と、クライアントが本文の送信許可を待つ[`Expect: 100-continue`](https://nodejs.org/docs/latest-v24.x/api/http.html#event-checkcontinue)もここで扱います。

Azure Storageの共通処理には、アカウント管理、要求ID、APIバージョンの確認を含めます。
ブラウザーからのオリジン間リクエストを制御するCORSも共用の対象です。
共有アクセス署名（SAS）を使うと、権限や利用期間を限定してアクセスを許可できます。
共有キー認証とSASでは、署名の対象を組み立てる規則がサービスごとに異なります。
この規則は共通の認証処理から分ける方針です。
ファイルI/O、ストリーム処理、チェックサム計算、排他制御も共通化します。

### 要求と応答のインターフェイス

要求を処理する関数をハンドラーと呼びます。
ハンドラーの引数は、要求情報と本文の読み書きを分担する3つの型です。
HTTPパーサーやソケットの型は公開しません。

| 型 | 役割 |
|---|---|
| `http_request` | メソッド、URL、ヘッダー、接続先、HTTPとHTTPSの区別を保持する |
| `body_reader` | 必要な分だけ要求本文を非同期で読み出す |
| `response_writer` | ステータス、応答ヘッダー、本文を非同期で書き出す |

ハンドラーのシグネチャの例です。

```cpp
cardio::promise<void> handle_request(
    const http_request& request,
    body_reader& body,
    response_writer& response);
```

一度のHTTP要求に複数の操作を含めるバッチでも、このインターフェイスを使います。
Azuriteでも[Blobの個別要求](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/handlers/BlobBatchSubRequest.ts)と[Tableの個別要求](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/table/batch/BatchRequest.ts)は`IRequest`を実装しています。

認証には[受信時のパスとクエリ](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/authentication/BlobSharedKeyAuthenticator.ts#L316-L352)が必要です。
エンコードされたままのURLを保存し、振り分けに使うデコード後の値と分けます。
アカウント名の指定方法は、パスに含める形式と`Host`に含める形式の2通りです。

ヘッダーは元の名前と値を受信順に保持し、同名の項目も残します。
これはAzuriteが[ヘッダー名の大文字と小文字を保ってメタデータを取り出す](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/utils/utils.ts#L30-L59)ためです。
検索時には大文字と小文字を区別せずにヘッダーを取得できるようにします。

## 非同期I/Oと接続管理

### Linuxでの初期構成

初期構成では、コルーチンの実行を管理するcardioのディスパッチャーは1つです。
接続受付用のコルーチンから、接続ごとに要求処理用のコルーチンを起動します。
すべての接続で1つのio_uringを共有します。
接続ごとにワーカースレッドを作る必要はありません。

[cardioのLinux向けガイド](https://github.com/kekyo/cardio/blob/a90ba9fdd8c7d611af22eefc86b9c17d613bfd9f/docs/ja/linux-io-uring.md)に従い、`CARDIO_WITH_LINUX_IO_URING=1`を定義し、liburingをリンクします。
ソケット操作に使うのは、単発のI/Oを発行する[公開APIの`cardio::io_uring::submit<T>()`](https://github.com/kekyo/cardio/blob/a90ba9fdd8c7d611af22eefc86b9c17d613bfd9f/include/cardio.h#L10297-L10346)です。

| 操作 | Linuxの実装 | Windowsの候補 |
|---|---|---|
| 接続受付 | `io_uring_prep_accept` | `AcceptEx` |
| 受信 | `io_uring_prep_recv` | `WSARecv` |
| 送信 | `io_uring_prep_send` | `WSASend` |
| ファイルの読み書き | `cardio::io_urings::read`、`write` | `OVERLAPPED`を使う非同期I/O |
| ファイルの開閉 | `cardio::io_urings::open`、`close` | Windowsのファイル操作 |

llhttpには受信のたびにデータを渡し、ヘッダーが揃ったところで[解析を一時停止](https://github.com/nodejs/llhttp#api)します。
操作の判定と認証を済ませてから、必要に応じて本文を読み取る構成です。
応答が一度で送り切れなければ、残りを続けて送ります。
Keep-Aliveで接続を再利用するため、先に届いた次の要求のデータは破棄しません。

切断やタイムアウト時には、実行中のI/Oの取り消しを要求します。
ただし、cardioによる取り消しが間に合うとは限りません。
OSが処理を終えるまでバッファと接続を保持します。

一度の発行で複数回の完了通知を受け取るmultishot方式は、cardioの単発のpromiseでは表現できません。
接続受付や受信にこの方式を導入するかは、単発方式の性能を測った後に判断します。

### Windowsへの移植

Windowsでは、複数の非同期I/Oの完了通知をまとめて受け取るI/O完了ポート（IOCP）を使う予定です。
ソケット操作には[cardioの`iocps::submit()`](https://github.com/kekyo/cardio/blob/a90ba9fdd8c7d611af22eefc86b9c17d613bfd9f/docs/ja/win32.md#L114-L157)の利用を検討します。

調査時点のcardioには[IOCPに関連付けたハンドルをポートの利用中は開いたままにするという制約](https://github.com/kekyo/cardio/blob/a90ba9fdd8c7d611af22eefc86b9c17d613bfd9f/include/cardio.h#L9818-L9829)があります。
HTTPサーバーでは、切断後にOSが同じハンドル値を再び割り当てる場合が検証の対象です。
[ソケットを再利用する方法](https://learn.microsoft.com/en-us/windows/win32/api/mswsock/nc-mswsock-lpfn_disconnectex)とcardio側の関連付け管理を検討し、採用する方式を決めます。

## 大容量Blobの転送

要求本文は固定長バッファで順に受信します。
バッファの初期サイズは64KiBです。
1GiBのBlobでも、転送中に本文全体をメモリに置く必要はありません。
書き込みが終わるまで次の受信を控え、書き込み済みのバッファを再利用します。
比較対象は、単一バッファ方式と、2つのバッファで読み書きを並行するダブルバッファリング方式です。

Azuriteの[Block Blobの保存処理](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/handlers/BlockBlobHandler.ts#L102-L149)では、保存したデータを読み直してMD5を計算します。
要求にCRC64が含まれる場合は、同じ読み出しでCRC64も計算します。

fasriteで採用するのは、受信データの書き込みと同時にチェックサムを更新する方法です。
この方法なら、チェックサムの計算のために保存済みのデータを読み直す手間を省けます。
受信長とチェックサムの検証に成功してからBlobを確定します。
検証に失敗したときや転送の途中で切断されたときに、不完全なBlobが読めないこともテストの対象です。

## 公式テストによる互換性の検証

### テストの範囲

調査したコミットの[`tests/`配下](https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests)で、`.test.ts`と`.test.js`を数えました。
合計は102ファイルです。

| Blob | Queue | Table | 共通 | アップグレード | 直下のテスト | 合計 |
|---:|---:|---:|---:|---:|---:|---:|
| 44 | 15 | 22 | 9 | 8 | 4 | 102 |

合格率は個々のテストケースと実行条件を単位に集計します。
Azuriteの[`npm test`](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/package.json#L331-L346)の対象は、`@loki`の付いたテストに限られます。
[公式のCI設定](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/.github/workflows/PrValidation.yml)で確認するのは、ファイル、メモリ、SQLなどの実行条件です。

### 公式テストをfasriteに接続する方法

Blobのテストの一部は、[環境変数`AZURITE_LIVE_TEST_CONNECTION_STRING`](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/testutils.ts#L231-L306)から接続先を読み取ります。
接続文字列の`BlobEndpoint`には、ローカルで起動したfasriteのURLを指定します。
[Blobのテスト用ファクトリー](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/BlobTestServerFactory.ts#L11-L46)が外部接続時に使うのは、起動や終了の処理を省いた代替オブジェクトです。

ただし、外部接続モードでは[ダウンロード中の切断を調べるテスト](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/apis/blob.test.ts#L472-L516)がスキップされます。
テスト内でサーバーのストリームを直接観察するためです。
[Queue](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/queue/utils/QueueTestServerFactory.ts)と[Table](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/table/utils/TableTestServerFactory.ts)のファクトリーも、それぞれ同じプロセス内でAzuriteを生成します。

実行方法は、各テストが何を検証するかに応じて選びます。

| 検証対象 | 実行方法 |
|---|---|
| 外部接続できるHTTP API | 公式テストの接続先をfasriteに設定する |
| サーバーの起動、終了、データの初期化を伴うAPI | テストの実行時にファクトリーを差し替え、設定を引き継いでfasriteのプロセスとテストデータを管理する |
| 内部APIや処理中の状態 | 公式テストからC++の実装に接続する方法を検討する。同じ動作をC++のテストに移植した場合は別に集計する |
| 永続化とアップグレード | 公式テストが用意するデータの保存、再起動後の読み出し、更新前後の互換性を確認する |
| [npmの構成](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/packageScripts.test.ts)や[VS Code拡張](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/common/vscStatusBarItem.test.ts)など | fasrite側で検証できる対象があるかを個別に調べる。対応する成果物がない項目も一覧に残す |

### テストコードの配置と判定

| 配置先 | 内容 |
|---|---|
| `deps/azurite/` | 比較対象のAzurite本体と公式テスト |
| `tests/compatibility/adapter/` | 接続先の切り替えとサーバーの起動、終了、データの初期化 |
| `tests/compatibility/runner/` | 公式テストの列挙、実行、対象サーバーの確認、結果の集計 |
| `tests/native/` | C++の単体テストと、公式テストから移植したケース |
| `tests/differential/` | Azuriteとfasriteに同じ要求を送り、応答を比較するテスト |

結果の記録に必要な項目は、元のファイル、ケース名、実行条件、実行先、判定です。
判定は「公式テストPASS」「移植版PASS」「失敗」「未対応」「SKIP」に分けます。
公式テストの合格件数には、移植版だけが合格した場合やAzurite自体に対して成功した場合を含めません。

差分テストではHTTPステータス、ヘッダー、本文、エラー応答を比較します。
要求IDや日時のように実行ごとに変わる値は、形式や要求との対応関係が検証対象です。
公式テストの期待値は変更せず、差分の原因を調べてfasrite側の修正方針を決めます。

## Azuriteとの性能比較

### 測定する範囲

| 測定対象 | 調べる内容 |
|---|---|
| HTTP処理のみ | 接続受付、要求解析、応答生成にかかる時間。サービス実装前から実行できる測定用サーバーを使う |
| メモリ保存時のAPI | 認証、要求の振り分け、Blob操作を含む処理量と応答時間 |
| ファイル保存時のAPI | ストレージI/Oやチェックサム計算を含む処理量と応答時間 |

HTTP処理だけの測定は、fasriteの通信処理を調べるためのものです。
Azuriteに対する改善度は、両サーバーで同じAPIと保存条件を使える項目から求めます。

### Blobの負荷条件

| 操作 | データ量と条件 |
|---|---|
| HEAD Blob | 応答本文なし |
| PUT Blob、GET Blob | 0B、1KiB、64KiB、1MiB、64MiB |
| Range GET | 4KiB、64KiB、1MiBの範囲を取得 |
| Put Block、Put Block List | 4MiBのブロックを複数転送して確定 |
| List Blobs | 100件、1,000件、10,000件 |
| Delete Blob | 単発と連続の削除 |

同時接続数の候補は1、8、32、128、512です。
両サーバーに同じ負荷生成プログラムを使い、認証方式、保存方式、Keep-Alive、ログ設定を揃えます。
CPUを1コアに限定した結果と、利用できる全コアでの結果を分けて記録します。

### 指標と改善度

処理量の指標は1秒あたりの成功要求数（RPS）と転送速度（MiB/s）です。
応答時間は中央値のp50に加えて、p95とp99も集計します。
p95は応答時間を短い順に並べたときの95%の位置の値、p99は99%の位置の値です。
CPU使用時間、最大常駐メモリ量（RSS）、エラー率も記録します。

| 指標 | 計算式 |
|---|---|
| スループット倍率 | `fasriteのRPS / AzuriteのRPS` |
| p99応答時間の削減率 | `(1 - fasriteのp99 / Azuriteのp99) × 100%` |

比較表には元の測定値と両サーバーのリビジョンを残します。
大容量のPUTで調べるのは、再読み出しを省いた効果とバッファ数を変えた効果です。
各変更の影響を区別できるように個別に測定します。

## 実装の順序と完了条件

各段階の成果物は、起動できるサーバーと、その時点の機能を確認できるテストです。
実装前に対象のテストが失敗することを確認し、実装後に同じテストを通します。
各段階の完了時には、それまでに実装した機能の全体テストも実行します。

### 第1段階　LinuxでHTTP要求を受信する

最初の成果物は、受信した本文を返す測定用HTTPサーバーです。
cardioとllhttpを組み合わせてMakefileでビルドし、サービスの処理から独立して検証します。

完了条件は、ヘッダーと本文の分割、チャンク形式、100-continue、Keep-Alive、途中切断のテストが通ることです。
HTTP処理だけのベンチマークで、処理量と応答時間も測定します。

### 第2段階　メモリ上でBlock Blobを保存して取り出す

`deps/azurite/`に公式コードを固定し、テストの一覧を作ります。
この段階で実装するのは共有キー認証、コンテナーの作成・削除、Block Blobの保存・取得です。

完了条件は、公式の[文字列のアップロードとダウンロード](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/apis/blockblob.test.ts#L158-L171)のテストがfasriteで通ることです。
このテストでは[前後処理でコンテナーを作成・削除](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/blob/apis/blockblob.test.ts#L68-L79)し、本文の一致とクライアント要求IDの応答も確認します。
ベンチマークでは、メモリに保存するAzuriteが比較対象です。

### 第3段階　大容量Blobをファイルに保存する

ファイル保存では、本文を分割して書き込むたびにチェックサムを更新します。
再起動後の読み出し、検証失敗や途中切断時の動作もテストの対象です。

完了条件は、大容量Blobを正しく転送しながらメモリ使用量を抑えられることです。
同時接続数を固定し、本文サイズに比例して転送用メモリが増えないことを確かめます。
性能比較の対象は、ファイル保存時のPUTとGETです。
Azuriteとfasriteの測定条件と結果を記録します。

### 第4段階　Blobの各操作と認証方式を揃える

Page Blob、Append Blob、範囲指定、リース、スナップショット、バージョン管理、バッチを順に追加します。
HTTPS、SAS、OAuth、CORSもこの段階の対象です。

完了条件は、Blobの公式テスト全件を集計し、各操作の互換性を公式テストと差分テストで確認することです。
内部状態に依存するケースも追跡し、未合格の項目と理由を明記します。
性能の評価対象は、前述のBlobの負荷条件すべてです。

### 第5段階　Queueを移植する

共通のHTTPサーバーにQueue用の処理を追加します。
キューを作成し、メッセージを送信、取得、更新、削除できるようにします。

完了条件は、公式テストと差分テストでQueueの互換性を確認することです。
メッセージが再び見える時刻と受領証の扱いも検証します。
Queueの全ケースを集計し、Blobのテストも再実行します。

### 第6段階　Tableを移植する

最初に実装するのは、エンティティの操作とODataを使った検索です。
続いて、[`X-HTTP-Method`による操作指定](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/table/generated/middleware/dispatch.middleware.ts#L93-L106)、`MERGE`、バッチ、トランザクションに対応します。

完了条件は、公式テストと差分テストでTableの互換性を確認し、3サービスを同時に利用できることです。
共通処理やアップグレードを含め、Linuxでの全件の結果を集計します。

### 第7段階　Windowsで同じサービスを動かす

ビルドにはMinGWを使い、通信とファイル操作をWindows向けの実装に切り替えます。
Windows実機での検証項目は、接続と切断の反復、処理中のキャンセル、ハンドルの再利用です。

完了条件は、Windowsで3サービスを起動し、互換性テストと性能比較を再現できることです。
OSごとの結果を記録し、Linuxの全体テストも再実行します。

## 計画全体の完了判定

最終確認の基準は、固定したコミットの公式テスト一覧です。
fasriteに対して全ケースで「公式テストPASS」を確認した時点で、全件合格と判定します。
内部APIや配布形態の違いで実行できないケースが残る間は、全件合格の目標は未達です。

性能評価の完了条件は、同じ条件で再測定でき、操作ごとの処理量、応答時間、リソース使用量、エラー率を両サーバーで比較できることです。
改善した条件と低下した条件をともに記録します。
