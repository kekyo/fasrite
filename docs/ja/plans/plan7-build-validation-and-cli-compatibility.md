# fasriteの検証環境と実行時の最適化、Azurite CLI互換性の改善計画（Plan7）

## 目標と実施順

利用者が起動スクリプトのコマンド名を`azurite`から`fasrite`に変更し、同じ引数でBlob、Queue、Tableを使えるようにします。
保存形式などfasrite固有の仕様は維持し、置き換える際に必要な変更をヘルプと利用例に示します。
実行時にはCPUが対応する命令に応じて処理を選びます。メモリ割り当てには標準のアロケーターとjemallocを使って同じ負荷をかけ、改善を再現できた場合にjemallocを採用します。

まず通常のビルドに静的解析を組み込み、メモリの誤用や未定義動作を検出する試験を整えます。
GitHub Actionsでプッシュやプルリクエストのたびにビルドと試験を実行し、Windows実機でも同じリビジョンの動作を確かめます。

| 段階 | 成果物 | その段階で確認できること |
|---:|---|---|
| 1 | Cppcheckを組み込んだMakefile | 通常のビルドで指摘を検出し、修正後は差分ビルドが通る |
| 2 | Valgrind、ASan、UBSanを個別に実行するターゲット | 本体と障害注入版の問題が試験の失敗として伝わる |
| 3 | GitHub Actionsのビルド・テストとCodeQL解析 | 新しい環境での再現性と各ジョブの成否を確認できる |
| 4 | agent-roverによるWindows実機試験 | 手元から一つのコマンドで転送、実行、結果回収、解放まで行える |
| 5 | SIMD命令に対応する処理の自動選択と検証用プログラム | 同一の実行ファイルがCPUに応じて安全な処理を選び、同じ結果を返す |
| 6 | Azuriteと共通の起動引数、ヘルプ、両コマンドの比較試験 | 起動後の接続先、保存、ログ、要求処理の一致と仕様差を確認できる |
| 7 | jemallocと標準のアロケーターの比較記録 | 改善率、ばらつき、副作用を基に採用範囲を決められる |
| 8 | 最終版の試験結果と採否の記録 | 各段階の完了条件、未達の項目、未検証の環境を照合できる |

## 比較の出発点

Plan6をマージした`develop`の`ee47fce2`を基準にします。[Makefile](../../../Makefile)のGCC、C++20、C99、Linuxのio_uringとWindowsのMinGW構成を使います。
[サブモジュール](../../../.gitmodules)の参照先を維持します。特に[Azurite 3.38.0][azurite]は`b84d407d`、[cardio 1.6.0][cardio]は`4796dd83`です。依存先のコードや公式テストの期待値は変更しません。

[Plan6の集計](plan6-results.md#L410-L465)を再現し、以降は同じ環境、同じ保存モードで前後を比較します。公式テストでは一つの宣言から複数のケースが生じるため、実行したケースと未対応の宣言を分けて数えます。

| 試験 | 合格ケース | 失敗 | SKIP | 未対応宣言 | 対象外宣言 |
|---|---:|---:|---:|---:|---:|
| Linuxのネイティブ試験 | 124 | 0 | 0 | 集計外 | 集計外 |
| Wineのネイティブ試験 | 90 | 0 | 34 | 集計外 | 集計外 |
| 公式テスト、メモリ | 1,600 | 0 | 6 | 114 | 18 |
| 公式テスト、ファイル | 1,616 | 0 | 6 | 98 | 18 |
| Windows 11実機の公式テスト抜粋 | 282 | 0 | 0 | 集計外 | 集計外 |

Linuxの124件には移植版15件が含まれます。公式テストの集計にはWineで動かした`exe`の10件が各モードに含まれます。Windows実機の結果は別に報告します。

以下の新しいターゲット名とコマンドは実装後の使用例です。各段階で試験や測定プログラムを先に用意し、変更前の失敗と変更後の合格を同じ条件で確かめます。
既に動作する機能は最初の合格を記録し、足りない条件を試験に加えます。ビルドして結果を確認できる単位でコミットし、警告は原因を調べて対処します。
外部APIを使うときは採用するバージョンの公式文書と公開APIのコメントを照合します。

## 第1段階　通常のビルドでCppcheckを実行

現在の`make`は`build/fasrite`を、`make test`は通常版に加えて`src/storage.cpp`を`FASRITE_TEST`付きでコンパイルした障害注入版を作ります。
どちらからでも[Cppcheck][cppcheck]が動くようにします。

1. `make cppcheck`で`src/`のC++ファイルと、そこから参照するヘッダーを検査します。障害注入版では条件付きの処理も解析します。テストドライバーとベンチマークは該当するビルドに合わせて検査し、単独ターゲットでも全体を検査できるようにします。`deps/`、生成物、外部のヘッダーを独立した解析対象から外します。
2. `make`、`make test`、実行ファイルの直接指定から同じ検査を呼びます。`make windows`と`make windows-tests`ではWindows用の型の幅、定義、インクルード先を使います。Linuxの`CARDIO_WITH_LINUX_IO_URING`とWindowsの`_WIN32`を混在させません。
3. C++20を指定し、エラーに加えて`warning`、`performance`、`portability`を検査します。[`--error-exitcode=1`][cppcheck-exit]で指摘をビルドの失敗として伝えます。誤検出は再現例で確認してから、理由、対象箇所、診断IDを限定して記録します。コマンドがない場合は必要なパッケージを示して終了します。
4. 並列ビルドでも構成ごとに一度だけ検査します。`--cppcheck-build-dir`の保存先を構成別に分け、ツールの版や解析条件が変わったら更新します。検査ターゲットをリンク入力の`$^`に含めず、変更のない再ビルドで再リンクが起きないようにします。`make clean`は検査ツールがなくても使えるようにします。

完了条件はクリーンビルド、変更なしの再実行、ヘッダーだけの変更、`make -j`で必要な検査が動くことです。
一時的な検査用ソースにCppcheckが検出できる誤りを入れ、通常ビルドが失敗し、修正後に成功することを確かめます。LinuxとMinGWで未解決の指摘を残しません。

## 第2段階　メモリと未定義動作の検査

### 検査する実行ファイル

[テスト用の起動処理](../../../tests/server.ts)は`FASRITE_BINARY`で切り替えられますが、[チェックポイント](../../../tests/native/checkpoint.test.ts)、[追記](../../../tests/native/append.test.ts)、[転送](../../../tests/native/transfer.test.ts)などの試験では`build/fasrite-test`を直接起動しています。
[公式テストのランナー](../../../tests/compatibility/runner/official.ts)と[アダプター](../../../tests/compatibility/adapter/native.ts)にも実行ファイルのパスが書かれています。環境変数を一つ指定するだけでは通常版と検査版が混ざります。

1. まず通常版の出力先`build/`を基準に、構成ごとにオブジェクト、依存ファイル、実行ファイル、試験結果を分けます。既存の`build/windows/`も独立させます。テスト側では通常版、障害注入版、`checksum`、`native-driver`、`batch-driver`を同じ構成から選びます。
2. 検査する構成のファイルが欠けていたら起動に失敗させます。別の構成をビルドしたまま各試験を実行し、起動したプロセスごとに実行パス、終了コード、シグナル、診断ログを照合します。
3. 次の検査を一つずつ追加します。Linuxで標準のアロケーターを指定して各検査を単独で実行し、jemallocとの併用を避けます。

| コマンド案 | 構成 | 試験で失敗とする条件 |
|---|---|---|
| `make test-asan` | `build/asan/`、AddressSanitizer（ASan）、`-fsanitize=address` | 範囲外アクセス、解放後の使用、二重解放、正常終了時のリークなど |
| `make test-ubsan` | `build/ubsan/`、UndefinedBehaviorSanitizer（UBSan）、`-fsanitize=undefined -fno-sanitize-recover=undefined` | 不正なシフト、符号付き整数のオーバーフロー、不正なアラインメントなど |
| `make test-valgrind` | `build/valgrind/`、デバッグ情報を含む通常のコードをValgrindのMemcheckで実行 | 不正な読み書き、未初期化値の使用、正常終了時に解決していないリークなど |

[サニタイザーのオプション][gcc-sanitize]はCとC++のコンパイルと最終リンクに反映し、`-O1 -g -fno-omit-frame-pointer`を使います。ASanとUBSanではそれぞれ`make test`相当の試験を通します。
[Memcheck][memcheck]では対象のC++プロセスだけを検査し、`--leak-check=full`、`--show-leak-kinds=all`、`--errors-for-leak-kinds=definite,indirect,possible`、`--error-exitcode=99`を使います。
最初に`checksum --verify`、次に3サービスでのデータの作成と読み出し、ファイルへの書き込みと再起動、途中切断、障害注入を検査します。

### 終了方法と診断の扱い

計画時に手元の既存バイナリをValgrind 3.22.0で確認しました。`build/checksum --verify`は正常終了し、未解放の領域は0バイトでした。
`build/fasrite --echo --port 0`に1回POSTし、HTTP 200と同じ本文を受け取った直後にSIGTERMで終了すると、`possibly lost`が9件、計1,000バイトでした。`definitely lost`と`indirectly lost`はともに0バイトです。
[無通信を監視する処理](../../../src/http.cpp#L117-L148)で確保した領域も含まれます。この時点では通常の終了処理を経た場合に残るか分かりません。

- テスト用の終了手順を設け、受付を止め、処理中のI/Oとタイマーの完了またはキャンセルを待ち、サーバーの所有する資源を解放して正常終了させます。上のPOSTを再現し、要求数や接続数を増やして残存量を調べます。正常終了時にも残る場合は確保元と最後の参照を調べます。
- [障害注入による終了コード71](../../../src/storage.cpp#L29-L38)、切断試験、親プロセス終了時の後始末は個別に評価します。意図した強制終了の試験でも、終了前の不正アクセスや想定外の異常終了は失敗です。強制終了時の残存量は正常終了時の判定から分けて記録します。
- 診断はプロセスごとのファイルに残し、親が子の終了を待って照合します。HTTP要求の失敗を期待する試験でも、検査ツールが報告したエラーを見落とさないようにします。io_uringを使った実際の送受信とファイル操作まで到達したことを確認します。

完了条件は検査ごとに独立したコマンドで試験が通り、検査用の異常を起こした場合には親の試験も失敗することです。
終了時の診断を調査し、正常終了時のリークや未解決のメモリエラーを残しません。検査後に通常ビルドを実行し、検査用のオプションが残っていないことも確認します。

## 第3段階　GitHub ActionsでのビルドとCodeQL解析

現在は`.github/workflows/`にワークフローがありません。`ci.yml`でビルドとテストを、`codeql.yml`で[CodeQLの詳細設定][codeql-setup]による解析を実行します。
`pull_request`は`develop`と`main`向け、`push`は両ブランチと`feature/`で始まるブランチを対象にします。初回は作業ブランチへのpushで検証します。
[手動実行][events]用の`workflow_dispatch`も用意します。GitHubの既定ブランチにワークフローが入るまでは手動実行に依存しません。

### ビルドとテスト

1. 最初のジョブはUbuntu 24.04の仮想マシンで動かします。4個のサブモジュールを固定したリビジョンで取得し、GCC、Make、pkg-config、liburing、OpenSSL、libxml2の開発パッケージ、OpenSSLのコマンド、Cppcheck、Node.js 24系を用意します。Plan6で使用したNode.jsは24.21.0です。
2. ルートで`npm ci`を実行します。Azuriteの依存関係のインストールと公式テストのビルドには既存のMakefileの手順を使います。キャッシュするのはロックファイルに対応する配布物です。前回のオブジェクト、テスト結果、`node_modules`の再利用を前提にしません。
3. `make`に続いて`make test`を実行します。チェックサム、TypeScriptの型検査、Vitestのネイティブ試験とAzuriteとの差分試験、移植版の集計までを必須にします。io_uringを初期化できない場合はカーネルとエラーを記録してジョブを失敗させ、利用可能な仮想マシンで再検証します。
4. ASan、UBSan、Valgrindをそれぞれ独立したジョブで実行します。さらにMinGWとWineのジョブを設け、`make windows-tests`、`make test-wine`を実行します。[Windows用パッケージのハッシュ](../../../windows-packages.sha256)とDLLの同梱を確認します。実機の接続設定は使いません。
5. 各ジョブでツールのバージョン、コミット、試験件数、終了状態を残します。失敗時にも該当する診断とJSONを回収できるようにし、資格情報、証明書の秘密鍵、試験用データは成果物から除外します。

### CodeQL

[GitHubのワークフロー例][codeql-example]と[コンパイル言語の手動ビルド手順][codeql-build]に合わせ、言語ごとに`github/codeql-action`の`init`と`analyze`を使います。
導入時にサポート中のバージョンと各アクションの入力を確認し、利用するコミットを固定します。リポジトリでコードスキャンを利用できるか、CodeQLの既定設定と重複しないかも確認します。

| 言語 | ビルド方式 | 解析対象の確認 |
|---|---|---|
| `c-cpp` | `manual` | `init`後に空の出力先で本体、障害注入版、チェックサム、両ドライバーとC++ベンチマークをコンパイルし、`analyze`で対象ファイルを確認する |
| `javascript-typescript` | `none` | `tests/`、`benchmarks/`、ルートの設定を対象にし、サブモジュール、依存パッケージ、生成物を除く |

通常のジョブの権限は`contents: read`を基本とし、解析結果を送るジョブに`security-events: write`を付けます。必要な場合に限りActionsやパッケージの読み取りを許可します。
フォークからの変更は`pull_request`で検査し、実機の資格情報や書き込み可能な秘密のトークンを渡しません。

完了条件は新しいチェックアウトでビルドとテストが完走し、両言語のCodeQL設定を検査できることです。現在のプライベートリポジトリではCodeQLの実行エラーをCIの合否に含めず、解析結果の検証は後日行います。
意図的に失敗させた試験がジョブにも反映されることを検証します。解析の実行失敗、解析対象の欠落、解析で見つかった問題を区別し、検出内容と対処を記録します。

## 第4段階　agent-roverによるWindows実機試験

[Windows用ランナー](../../../tests/compatibility/runner/windows.ts)はWindows上で動作し、通常版、障害注入版、ドライバーを使い分けます。
Plan6では実機への転送と起動に`build/plan6/real/`の作業用スクリプトを使いました。`build/`はGitの管理外なので、新しいチェックアウトから同じ試験を実行するための手順をリポジトリに追加します。

### 実機を使わずに準備できる範囲

- [agent-rover][rover]をnpmの開発依存に加え、ロックファイルに記録します。`make windows-tests`は引き続きクロスビルドを担当します。新しい`make windows-test-package`でビルド、依存関係の準備、転送用ディレクトリの作成と検査まで行います。
- `build/windows/`に`fasrite.exe`、`fasrite-test.exe`、`native-driver.exe`と実行に必要なDLLを配置します。Windows x64用Node.js、`package.json`、試験ランナー、`tests/server.ts`、アダプター、Azuriteのビルド済みテストと実行に必要な依存関係もそろえます。Windows用の配布物のバージョンとハッシュを確認します。
- 転送対象を列挙し、相対パス、サイズ、ハッシュとリビジョンを記録します。Linux専用のネイティブモジュール、作業ディレクトリ外を指すリンク、接続設定、個人のデータを含めません。ファイルの欠落や不一致は接続前に検出します。

### 実機での実行と解放

`make test-windows-rover`で準備から実行まで行います。接続先には利用者が管理する`.agent-rover`の`win11`セクションを指定し、接続先やトークンをコミットしません。
[接続時の再試行][rover-connect]と[公開APIのコメント][rover-api]に沿ってTypeScriptの実行処理を作ります。

1. `connectRemoteAgent`で接続します。実機が使用中なら空くまで間隔を置いて再試行し、設定の誤りや認証失敗は区別して報告します。接続後にWindowsのバージョンと実行環境を確認します。
2. `files.mkdtemp()`で今回専用のディレクトリを確保し、準備済みのファイルを転送して照合します。`processes.launchManaged()`で同梱のNode.jsを起動し、作業ディレクトリを転送先にして`node tests/compatibility/runner/windows.ts`を実行します。固定ポートを使う試験は直列に実行します。
3. `waitForExit()`で終了を待ち、終了コード、標準出力、標準エラー、試験ごとの件数を回収します。成功時にも期待した試験の欠落、想定外の保留、異常な診断があれば失敗とします。
4. 成功、失敗、時間切れ、中断の各経路で、所有するプロセスと子孫を`releaseAsync()`で解放し、今回の一時ディレクトリだけを削除します。後始末が失敗しても外側の`finally`で`agent.release()`を呼びます。通信断で回収できなかった結果や未削除の資源を記録し、集計は接続を解放してから手元で行います。

完了条件は新しいチェックアウトからWindows実機で次を再現し、失敗時の終了状態の伝達と実機の再利用も確認できることです。

- Windows固有のパスを含む設定49件、UTF-8の3件、メモリとファイルのそれぞれでBlock Blob 91件、Queue 9件、Table 15件の計282件。
- 受信中の接続リセット、送信中断と再取得、本文と更新記録の書き込み・同期の障害4種、チェックポイントの途中4か所での強制終了と再起動後の内容。
- 第5、6段階で追加するCPU別の検査とCLI試験。既存の282件とは別に集計します。Wineの合格と実機の合格も分けて記録します。

## 第5段階　実行時のCPU判定とSIMD処理の選択

SIMDは一つの命令で複数のデータを処理する仕組みです。ここでの目標は配布する実行ファイルを共通にし、起動したマシンで使用できる命令に応じて正しく動作するコードを自動選択することです。

現在、fasriteが明示的にCPUの命令を選んでいる箇所は[CRC64の計算](../../../src/crc64.cpp)です。x86-64のGCC系ビルドには、SSE2と桁上がりなしの乗算命令PCLMULを使う`update_blocks`と、表を使う汎用の`update_table`があります。
既に入力が256バイト以上で[`__builtin_cpu_supports("pclmul")`][gcc-cpu]が真のときに前者を使っています。[既存の検証プログラム](../../../benchmarks/checksum.cpp)は参照計算との一致を確認しますが、どの処理を実行したかは検査していません。

| 実行環境と入力 | 選ぶ処理 |
|---|---|
| 専用の処理を含むx86-64版、SSE2とPCLMULが使用可能、256バイト以上 | PCLMULを使う処理。端数は汎用処理で計算 |
| 同じCPUで256バイト未満 | 汎用処理 |
| 必要な命令を一つでも使えない、判定できない、または専用の処理を含まないビルド | すべての長さで汎用処理 |

1. CRC64の計算では、実行時のCPU機能の判定と入力長による処理の選択を別々に検証します。LinuxとMinGWで利用できるコンパイラーの機能を使い、初めてCRC64を計算するまでに対応命令を判定します。複数のハッシュ処理から同時に使っても結果が変わらないようにします。
2. 命令の指定は専用の関数内に限ります。共通部分は配布先の基本命令で動作させ、ビルドしたマシンのCPUに合わせる`-march=native`や全体への`-mpclmul`は使いません。OpenSSLなどが内部で選択する処理は各ライブラリに任せます。
3. 検証用プログラムから実際の選択結果を取得できるようにします。試験用の指定では検出した機能を無効にすることだけを許し、未対応の命令を強制実行できないようにします。実際のCPU判定を使う試験と、機能を無効にする試験を分けます。
4. `make test-simd`で同一のバイナリを対応CPUと非対応CPUで実行します。非対応実機がない場合は[QEMU][qemu]でPCLMULを公開しない仮想CPUを指定し、プログラム自身が非対応と判定したことも確かめます。エミュレーションと実機の結果を区別します。第3段階のLinuxジョブにこの試験を、第4段階の転送対象にMinGW版の検証プログラムを加えます。
5. 長さ0、1、63～65、255～257バイト、大きな入力、先頭位置をずらした入力、分割して前回の値から再開する入力を検査します。1ビットずつ計算する既存の参照値と照合し、Blobの転送と更新記録の復旧も確認します。`make bench-checksum`で処理を選ぶ費用と各経路の速度を比較します。

完了条件は対応CPUで専用処理を実際に使い、非対応CPUでは利用者の指定なしで汎用処理に切り替わることです。
どちらの環境でも不正命令による停止がなく、参照値と一致することを確認します。対応CPUで汎用処理だけを実行した結果は非対応環境の試験と分けます。

## 第6段階　Azuriteの代わりに使えるCLI

### 互換性の基準

対象は3サービスをまとめて起動する`azurite`コマンドです。[固定版の引数定義][az-env]とヘルプから、重複を除いて長い名前のオプション26種類と短縮形6種類を確認しました。
[起動処理][az-start]と[Microsoftの利用手順][az-doc]を参照し、次のコマンドで得られるヘルプを照合します。

```sh
node deps/azurite/dist/src/azurite.js --help
build/fasrite --help
```

現在の[差分試験](../../../tests/differential/reference.ts)はサービス別の`main.js`を起動しています。新しいCLI試験では統合版の`azurite.js`とfasriteをそれぞれ空の作業ディレクトリで順番に起動します。
共通の引数列をそのまま渡し、正常終了、起動失敗、待ち受けの開始を区別します。固定ポートを共有する試験では一方の終了を確認してから他方を起動します。
外部へのテレメトリー送信は行わず、Azuriteで無指定時の動作を調べる場合も通信先を試験環境内に限定します。

### 引数ごとの方針

| 引数 | 現状とPlan7での扱い |
|---|---|
| `-h`、`--help`、`help` | 使用法、値の形式、既定値、排他条件、fasrite固有の引数を表示して終了する |
| `-v`、`--version`、`version` | 既存の3形式を維持する。fasriteの名前と互換対象のAzuriteのバージョンを区別して表示する |
| `-l`、`--location DIR` | `-l`を追加する。保存先を省略した場合はAzuriteと同じく作業ディレクトリを使う案とする |
| `--inMemoryPersistence`、`--extentMemoryLimit MB` | メモリ保存を明示できるようにし、BlobとQueueの本文の合計に上限を適用する |
| `--blobHost`、`--queueHost`、`--tableHost` | 現在はループバック固定。サービスごとに待ち受けアドレスを指定できるようにする |
| `--blobPort`、`--queuePort`、`--tablePort` | 既存の個別指定を維持する。既定値は順に10000、10001、10002。0ではOSが選んだポートを通知する |
| `--blobKeepAliveTimeout`、`--queueKeepAliveTimeout`、`--tableKeepAliveTimeout` | 接続を再利用できる時間をサービスごとに秒で指定する。既定値は5秒 |
| `-s`、`--silent` | 既定でアクセスログを表示し、指定時は抑止する。起動通知とエラーは表示する |
| `-d`、`--debug FILE` | 現在の値なしの`--debug`を改め、指定したファイルに診断を記録する。パスの省略時はエラーにする |
| `-L`、`--loose` | Azuriteで許容される未対応ヘッダーやパラメーター、Append Blob作成時の本文の扱いを切り替える |
| `--disableProductStyleUrl` | 要求先のホスト名によるアカウント選択を無効にし、パス先頭のアカウントを使う |
| `--disableTelemetry` | fasriteはテレメトリーを送信しないため、指定を受理して現在の動作を保つ |
| `--skipApiVersionCheck` | 指定時はAPIバージョンの検査を省略する。省略時は`AZURITE_SKIP_API_VERSION_CHECK`の値が小文字の`true`の場合だけ検査を省く |
| `--accountConfigFilePath`、`--accountConfigAsJson` | どちらか一方を指定する。`AZURITE_ACCOUNTS`に複数アカウントを設定した場合も、重複検査と保存済み設定との統合を維持する |
| `--cert`、`--key`、`--pwd`、`--oauth basic` | 現在のPEM形式の証明書と鍵に加え、PFX形式の証明書とパスワードを扱う。OAuthには引き続きTLSを要求する |

### 6.1　引数の解析とヘルプ

[起動処理](../../../src/main.cpp)から引数の解析と組み合わせの検証を切り出し、[既存の設定処理](../../../src/config.cpp)と共用します。
最初にヘルプ、版表示、短縮形を検証します。`-l`と`-L`の区別、長い名前と値を空白または`=`で区切る形式、繰り返し指定、空文字、空白を含むパス、JSON、Windowsのドライブ名を比較します。
未知の引数、値の欠落、不正な数値、矛盾する指定は原因と引数名を標準エラーに出し、非ゼロで終了します。
ヘルプとバージョンの表示では終了コード0を返します。これらの表示や引数エラーでは待ち受けや保存先の変更を行いません。

`--service`、`--port`、`--echo`、`--metrics`、`--buffers`、`--durability`、Linuxの`--hash-workers`、`--versioning`、`--accountStorePath`、`--accessLog`はfasrite固有の引数として説明します。
`--port`とサービス別ポート、`--versioning`とアカウント設定、`--accessLog`と`--silent`の同時指定を拒否します。
`--service`で起動対象を限定した場合は、対象外のサービスへの個別指定をエラーにします。

### 6.2　保存モードと上限

現状のfasriteでは`--location`を省略するとメモリモードになります。既定値を変更する前に、[試験の起動処理](../../../tests/server.ts)、直接起動する試験、公式テストのアダプター、Windows用ランナー、ベンチマークで保存モードとログの有無を明示します。
先に`--inMemoryPersistence`と`--silent`を使えるようにして従来の試験を通し、次のコミットで無指定時の動作を切り替えます。

- ファイルモードでは保存先を作成し、同じ保存先で再起動して3サービスのデータを復元します。メモリモードではデータをディスクに残さず、再起動後は空にします。`--inMemoryPersistence`と`--location`または永続保存用の`--accountStorePath`は併用できません。設定ファイルの読み込みと明示した診断ログはデータ保存と区別します。
- [fasriteの保存形式](plan6-results.md#L141-L153)はAzuriteのLokiDBと異なります。両者はアカウント設定に[同じファイル名][az-account]`__azurite_db_account_models__.json`を使います。保存先を変更する前に形式を確認し、互換性がなければ既存ファイルを書き換えずに別の保存先を案内します。試験では起動前後のファイルの内容が一致することを確認します。データ移行は[当初の計画](plan1-port-azurite.md#L9-L11)どおり対象外です。
- `--extentMemoryLimit`は`--inMemoryPersistence`指定時だけ有効です。[Azuriteの容量設定][az-limit]と[本文の保存処理][az-memory]に合わせ、1 MBを1,048,576バイトとし、省略時は物理メモリの50%を目安とします。上限の対象は保持している本文です。Tableの行やプロセス全体の常駐メモリは含めません。
- BlobとQueue、複数のアカウントで上限を共有します。共有する領域は一度だけ数え、最後の参照がなくなったときに解放します。境界の前後、同時更新、上書き、スナップショット、削除、中断を試験します。超過時にはHTTP 409と`MemoryExtentStoreAtSizeLimit`を返し、旧データと残容量を保ちます。0、小数、負数、範囲外の値は固定版での挙動を確認し、扱えない値を無制限と解釈しません。

### 6.3　待ち受けとログ

- [HTTPリスナー](../../../src/http.cpp#L665-L727)にサービスごとのアドレス、ポート、再利用時間を渡します。既定の`127.0.0.1`を維持し、`0.0.0.0`は明示した場合だけ使います。IPv4と`localhost`から検証し、ホスト名やIPv6は各OSで扱える範囲と差を記録します。未対応の指定で別のアドレスに切り替えません。
- 統合起動では[公式バイナリ試験][az-binary]に合わせ、サービスごとに開始と待ち受け成功を通知します。実際にバインドしたアドレス、ポート、HTTPまたはHTTPSを示します。`--port 0`を使うテスト用の`Listening on ...`形式とは区別します。ポート重複や使用中のポートで起動できなければ、途中まで開いたリスナーを残しません。
- [Keep-Aliveの応答ヘッダー](../../../src/http.cpp#L532)と[無通信時間の監視](../../../src/http.cpp#L117-L148)に同じ設定を反映します。既定では5秒と通知し、回収まで1秒の余裕を設けます。転送途中の無通信上限60秒とは別に扱います。0を指定したときは[固定版の設定処理][az-keep]と実際の接続の再利用を照合します。
- アクセスログには実際の接続元と応答ステータスを記録します。`--silent`と`--debug FILE`を併用したときもファイルに診断を残します。出力先の作成、書き込み失敗、再起動時の動作を検査します。[現在のアダプター](../../../tests/compatibility/adapter/native.ts#L520-L565)が値なしの`--debug`で標準エラーを読む箇所は実際のログファイルを検査するよう変更します。

### 6.4　要求の解釈と認証

- [アカウントの選択とパスの解釈](../../../src/azure.cpp#L226-L270)に同じURL設定を渡します。ホストとパスが異なるアカウントを示す場合、セカンダリ、署名付きの要求、バッチ内の要求を検証します。待ち受け先を変える`--blobHost`などとは独立に扱います。
- `--loose`の対象は[固定版の検査項目][az-strict]と[Append Blobの作成条件][az-append]から決めます。現在は[本体](../../../src/blob.cpp#L1132)から`validate_append_length`へ常に`false`を渡しているため、引数の有無で実際のHTTP応答が切り替わることを試験します。認証、署名、有効期限、容量制限は緩めません。
- [証明書の組み合わせ][az-limit]に合わせ、`--cert`と`--key`ではPEM、`--cert`と`--pwd`では[OpenSSLで読めるPFX][openssl-pfx]を使います。パスワードの誤り、鍵の不一致、無効なOAuth設定を拒否し、TLS設定の失敗時に平文で起動しません。標準出力、エラー、アクセスログ、診断ファイルにパスワード、鍵、認証ヘッダー、署名付きURLの`sig`を残さないことを検査します。

### 置き換えの確認

次の例ではコマンド名だけを入れ替え、SDKから3サービスに接続して、データの作成、読み出し、再起動後の状態を比較します。ファイル保存の例はサーバーごとに別の作業ディレクトリで実行します。

```sh
azurite -s -l ./data --blobPort 11000 --queuePort 11001 --tablePort 11002 --disableTelemetry
fasrite -s -l ./data --blobPort 11000 --queuePort 11001 --tablePort 11002 --disableTelemetry

azurite --inMemoryPersistence --extentMemoryLimit 64 -d ./logs/debug.log --disableTelemetry
fasrite --inMemoryPersistence --extentMemoryLimit 64 -d ./logs/debug.log --disableTelemetry
```

6.1～6.4の各段階で該当する組み合わせと異常系を通します。完了条件は引数なしの起動と上記の例が動作し、固定版の各引数を「共通の動作」「fasriteでの仕様差」「未対応」に分類して試験結果を示せることです。
Linux、Wine、Windows実機でパスと引数の扱いを確認し、利用例と仕様差をヘルプとREADMEに反映します。JavaScriptの引数解析ライブラリ自体に依存する[公式の版表示試験][az-version]と、fasriteの実行ファイルを起動した結果は別に数えます。

## 第7段階　jemallocの効果測定と採否

### 比較する構成

対象は標準の`malloc`を置き換える[jemalloc][jemalloc]です。[Plan6の無通信接続の測定](plan6-results.md#L8)では、受信バッファの変更で1万接続時の常駐メモリ（RSS）が671.2 MiBから124.2 MiBに減りました。
この差は既に取り込んだ変更によるものです。第6段階までを反映した同じLinux版の実行ファイルで、アロケーターだけを変更して測定します。

1. Aをシステム標準、Bをjemallocとします。[公式の導入方法][jemalloc-start]に従い、計測プログラムがBのfasriteを起動するときだけ`LD_PRELOAD`を指定します。シェル全体、Node.jsの計測側、比較用のAzurite、C++クライアントには設定しません。
2. 速度を測る前に、対象プロセスの`malloc`と`free`をどのライブラリが提供しているか、バージョンと設定も含めて確認します。ロードに失敗して標準のまま動いた回や、Aにもjemallocが入った回は無効とします。速度の測定中はアロケーターの診断出力と統計収集を止めます。
3. [既存の測定処理](../../../benchmarks/suite.ts)と[集計項目](../../../benchmarks/compare.ts)を利用し、`make bench-allocator`でAとBのfasrite同士を比較します。既存の`bench-compare`によるAzuriteとfasriteの比較は別に扱います。各回で新しいプロセスと空の保存先を使います。

### 負荷と測定値

| 負荷 | 条件 | 主に測る値 |
|---|---|---|
| [接続の確保と回収](../../../benchmarks/idle.ts) | 1,000接続と1万接続、本文なしと192 KiBの送受信後 | 接続中、待機中、回収後のRSSと最大RSS |
| [Blob](../../../benchmarks/blob.ts)、[Queue](../../../benchmarks/queue.ts)、[Table](../../../benchmarks/table.ts) | 小さな本文や行の作成、取得、更新、削除。1、8、32並列。メモリとファイルの両モード | 秒間の成功要求数（RPS）、サーバーのCPU時間、応答時間 |
| [断片化したBlob](../../../benchmarks/fragments.ts) | 1 MiBを1、128、1,024分割して範囲取得、追記、部分更新を反復 | RPS、最大RSS、削除後のRSS |
| [大容量GET](../../../benchmarks/get.ts)と[混在負荷](../../../benchmarks/mixed.ts) | 64 MiBを1、4接続で取得。並行して3サービスに小さな要求を送る場合も測る | 転送速度、各サービスの待ち時間、CPU時間、最大RSS |

サーバーとクライアントのCPU割り当て、コンパイラーと最適化、保存先のデバイス、キャッシュの準備、接続数、要求数、バッファ数、ログ設定を固定します。
ファイルモードでは要求ごとに同期する`strict`と、複数の要求で同期を共有する`group`を分けます。ハッシュ処理を別スレッドに任せる場合も同じワーカー数で比較します。
各回で同じ準備負荷をかけ、小さな要求では応答時間の分布を比較できるだけの件数を確保します。

- 最初にA同士を繰り返し測り、同じ条件でも生じる変動率を求めます。次にA→B、B→Aの順を交互にし、条件ごとに10組を目安に測ります。改善が見えた条件は時間帯を変えて再測定します。
- 各回の値、中央値と範囲、応答時間の50、95、99パーセンタイル（p50、p95、p99）、失敗と再試行の件数を保存します。各組の処理量の増加率は`(B / A - 1) × 100%`、同じ負荷での応答時間、要求あたりのCPU時間、RSSの削減率は`(1 - B / A) × 100%`です。基準値が0なら元の単位で差を示します。
- 本文の一致、操作件数、再起動後の復旧を検査します。失敗した回は原因を記録し、改善率の集計から外して再測定します。エラーが増えたままの構成は採用しません。

### 採用の判断

測定に先立ち、各負荷で表のどの値を改善の基準にするかを記録します。A同士の変動率の絶対値から95パーセンタイルを求め、測定のばらつきの目安にします。
採用の目安は、組ごとの改善率の中央値がこの値を上回り、10組中9組以上で改善し、再測定でも同じ傾向が出ることです。
速度が上がってもp99が延びたり、回収後のRSSが増え続けたりする場合は、その差も同じ条件で評価します。

| 結果 | 実装への反映 |
|---|---|
| 代表的な負荷で改善を再現し、他の負荷で測定のばらつきを超える悪化がない | 検証済みのLinux構成でjemallocを既定にし、標準に戻せるビルド指定を用意する |
| 特定の負荷に限って改善し、他の条件では不利になる | 効果の出る条件を明記し、該当する利用者が`ALLOCATOR=jemalloc`を選べる形で採用する |
| 差が再現しない、整合性や安定性を保てない、または費用が効果を上回る | 標準を維持し、試作のリンク設定と製品の追加依存を取り除く。再測定手順と見送り理由を残す |

採用する場合はMakefileでリンクした配布用の構成でも提供元と改善率を再確認し、利用者が`LD_PRELOAD`を設定せず使えるようにします。
`ALLOCATOR=system`と`ALLOCATOR=jemalloc`の成果物を区別し、後者の明示指定時に依存関係がなければ必要な開発パッケージを示します。採用時は第3段階のLinuxジョブで両方を検査します。Windowsと第2段階の検査では標準のままにします。
完了条件は採否にかかわらず、負荷ごとの改善率と悪化幅、判断の根拠、再現方法を示し、採用する構成で全体試験が通ることです。

## 第8段階　全体試験と完了判定

最終リビジョンで次の試験を実行します。3分を超える見込みの処理ではログと終了状態を保存し、タイマーを使って完了を確認します。
同じポートや結果ファイルを使う試験は順番に実行します。性能の測定は試験と時間を分けます。

```sh
make
make test
make test-asan
make test-ubsan
make test-valgrind
make test-simd
make windows-tests
make test-wine
make test-windows-rover
make inventory
MODE=memory make compatibility-all
MODE=file make compatibility-all
make compatibility-report
```

[公式ランナー](../../../tests/compatibility/runner/official.ts)は未対応やSKIPが残ると非ゼロで終了します。Plan6では両モードの`make compatibility-all`が終了コード2、[集計](../../../tests/compatibility/runner/summary.ts)が0でした。
両モードと集計は直前の終了コードにかかわらず実行し、各終了状態を保存します。終了コード2だけで既知の未対応と判断すると、ビルドや実行の失敗も見落とします。

今回の`build/official-all-memory.json`、`build/official-all-file.json`、`build/compatibility-cases.tsv`、`build/compatibility-summary.tsv`を照合します。
出力の欠落、異なるリビジョンの混入、新しい失敗、消えた合格、実行先を確認できない合格、未対応やSKIPの増加を調べます。件数が同じ場合も宣言位置と実行時のケース名を比較します。
既知の未対応が残る間は公式全件合格とは記録しません。

| 項目 | 完了時に示す証拠 |
|---|---|
| Cppcheck | 通常・差分・並列ビルドでの解析結果、検出時のビルド失敗と修正後の成功 |
| Valgrind、ASan、UBSan | 各構成で実行した試験、子プロセスの診断、正常終了時の解放、意図した異常終了の判定 |
| GitHub Actions | ビルドと試験の実行記録、後日検証する言語別のCodeQL設定 |
| agent-rover | Windows実機での試験件数、障害と復旧、結果回収、終了後の解放を確認した記録 |
| SIMD | 実行時のCPU判定、実際に選んだ処理、対応・非対応環境での計算結果と速度 |
| CLI | コマンド名だけで置き換えられた起動例、引数別の試験結果、仕様差と未対応の一覧 |
| jemalloc | 比較条件、各回の実測値、改善率、採用範囲または見送りの理由、最終ビルドでの再確認 |

実行ログと測定値は`build/plan7/`にまとめます。実装を終えた時点で`plan7-results.md`を作り、各段階の完了条件と照合します。
実行できなかった環境、再現しなかった結果、未解決の指摘を区別し、実施していない試験を合格に含めません。

[azurite]: https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d
[cardio]: https://github.com/kekyo/cardio/tree/4796dd839a9a7b8b46ad2f622834d44a33261c98
[cppcheck]: https://cppcheck.sourceforge.io/manual.html
[cppcheck-exit]: https://github.com/cppcheck-opensource/cppcheck/blob/main/cli/cmdlineparser.cpp
[gcc-sanitize]: https://gcc.gnu.org/onlinedocs/gcc/Instrumentation-Options.html
[memcheck]: https://valgrind.org/docs/manual/mc-manual.html#mc-manual.leaks
[codeql-setup]: https://docs.github.com/en/code-security/concepts/code-scanning/setup-types
[events]: https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch
[codeql-example]: https://github.com/actions/starter-workflows/blob/main/code-scanning/codeql.yml
[codeql-build]: https://docs.github.com/en/code-security/how-tos/find-and-fix-code-vulnerabilities/manage-your-configuration/codeql-for-compiled-languages
[rover]: https://github.com/kekyo/agent-rover/blob/ea377013e83705144339d6af4c9eb91a96a2f9a9/README_ja.md
[rover-connect]: https://github.com/kekyo/agent-rover/blob/ea377013e83705144339d6af4c9eb91a96a2f9a9/agent-rover/src/driver/connection.ts#L1714-L1732
[rover-api]: https://github.com/kekyo/agent-rover/blob/ea377013e83705144339d6af4c9eb91a96a2f9a9/agent-rover/src/index.ts
[gcc-cpu]: https://gcc.gnu.org/onlinedocs/gcc/x86-Built-in-Functions.html
[qemu]: https://www.qemu.org/docs/master/user/main.html
[az-env]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/Environment.ts
[az-start]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/azurite.ts
[az-doc]: https://learn.microsoft.com/en-us/azure/storage/common/storage-install-azurite
[az-account]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/utils/constants.ts#L14
[az-limit]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/ConfigurationBase.ts
[az-memory]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/persistence/MemoryExtentStore.ts
[az-binary]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/linuxbinary.test.ts#L73-L133
[az-keep]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/ServerBase.ts#L49-L51
[az-strict]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/middlewares/StrictModelMiddlewareFactory.ts
[az-append]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/blob/handlers/AppendBlobHandler.ts#L35
[openssl-pfx]: https://docs.openssl.org/3.0/man3/PKCS12_parse/
[az-version]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/tests/common/cliVersion.test.ts
[jemalloc]: https://jemalloc.net/jemalloc.3.html
[jemalloc-start]: https://github.com/jemalloc/jemalloc/wiki/Getting-Started
