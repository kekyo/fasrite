# fasriteの配布パッケージとDockerイメージの生成計画（Plan8）

## 目標

LinuxとWindowsで、利用者がfasriteをビルドせずにBlob、Queue、Tableを起動できるようにします。
npmでのインストール手順は`npm i -g fasrite`です。
Podmanで生成するLinux用のイメージでは、Azuriteの起動コマンド、ポート指定、保存先の指定を引き継げるようにします。

Linux版は起動時に非同期I/Oの方式を自動で選びます。
カーネルの非同期I/O機能である`io_uring`が使える環境では現在の実装を使い、制限された環境では同じ実行ファイルで別の方式を使います。
目標はDockerやPodmanの標準設定で、利用者が権限を追加せずに起動できることです。

Plan8の範囲は配布物の生成と検証までです。npmやコンテナレジストリへの公開とGitHub Releasesへの掲載は別の作業とします。

## 配布対象

表の○は生成と動作確認の対象、×は対象外です。debはディストリビューションとリリースごとに分けます。
ZIPは展開したディレクトリからそのまま起動できるportable版です。NSISはWindows用インストーラーの作成に使います。

| 配布形式 | Linux i686 | Linux amd64 | Linux armv7l | Linux arm64 | Linux riscv64 | Windows x86 | Windows x86_64 |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| deb（Debian 13 / trixie） | ○ | ○ | ○ | ○ | ○ | × | × |
| deb（Ubuntu 24.04 / noble） | × | ○ | ○ | ○ | ○ | × | × |
| deb（Ubuntu 26.04 / resolute） | × | ○ | ○ | ○ | ○ | × | × |
| AppImage | ○ | ○ | ○ | ○ | × | × | × |
| NSIS | × | × | × | × | × | ○ | ○ |
| ZIP（portable） | ○ | ○ | ○ | ○ | ○ | ○ | ○ |
| npmの実行ファイル | × | ○ | × | ○ | × | ○ | ○ |
| Dockerイメージ | × | ○ | ○ | ○ | ○ | × | × |

- Ubuntu 24.04と26.04ではi386用の生成も動作確認も行いません。Linux i686のdebはDebian 13だけで扱います。Debian 13では[amd64上の32ビット実行環境][debian-arch]で検証します。
- AppImageは[公式ランタイムの対象][appimage-runtime]に合わせて4種類とし、riscv64を除外します。Linux riscv64ではdeb、ZIP、Dockerイメージを利用できます。
- npmから除外するのはLinuxのi686、armv7l、riscv64です。Windowsのx86は対象に残します。npmではLinux i686とWindows x86のCPU名がともに`ia32`なので、OSとCPUの組み合わせで判定します。
- DockerイメージはLinuxの4種類です。`linux/386`とWindows用イメージは生成しません。

### CPU名の対応

ビルド対象をOSとCPUで識別し、生成時に各形式の名前に変換します。右端の列にはコンテナの実行環境を表すOCIプラットフォーム名を示します。
「－」の組み合わせには配布物を作りません。

| OSとCPU | debのArchitecture | AppImageのARCH | npmのos / cpu | OCIプラットフォーム |
|---|---|---|---|---|
| Linux i686 | `i386` | `i686` | － | － |
| Linux amd64 | `amd64` | `x86_64` | `linux / x64` | `linux/amd64` |
| Linux armv7l | `armhf` | `armhf` | － | `linux/arm/v7` |
| Linux arm64 | `arm64` | `aarch64` | `linux / arm64` | `linux/arm64` |
| Linux riscv64 | `riscv64` | － | － | `linux/riscv64` |
| Windows x86 | － | － | `win32 / ia32` | － |
| Windows x86_64 | － | － | `win32 / x64` | － |

## 現状と実施順

基準は`develop`の`bdfabc99`です。[Plan7の結果](plan7-results.md)と、その後に追加した[CLIのバージョン表示](../../../src/version.h.in)を引き継ぎます。
[Azurite 3.38.0][azurite]は`b84d407d`、[cardio 1.6.0][cardio]は`4796dd83`です。サブモジュールの参照先と外部コードは維持します。

| 段階 | 成果物 | その段階で確認すること |
|---:|---|---|
| 1 | OSとCPUごとのビルドと配布用ファイル一式 | Linux amd64とWindows x86_64で起動でき、同じバージョンを表示する |
| 2 | LinuxでI/O方式を自動選択する実行ファイル | 同じバイナリでホストと標準設定のコンテナの両方からデータを読み書きできる |
| 3 | Azurite互換のLinux amd64イメージ | DockerとPodmanで起動引数、保存、停止、再起動を確認できる |
| 4 | LinuxとWindowsのportable ZIP | 開発環境のない端末で展開して起動できる |
| 5 | deb、AppImage、NSIS | 各形式でインストールまたは直接起動ができ、更新してもデータが残る |
| 6 | CLIと4環境の実行ファイルをまとめたnpmパッケージ | 隔離したレジストリでグローバルインストールから削除まで試せる |
| 7 | 全対象の配布物と複数CPUをまとめたイメージ | 対応表と実際の配布物が一致し、対象ごとの実行結果が分かる |
| 8 | CIの生成手順と最終検証記録 | 同じコミットから配布物を再生成し、全体試験と照合できる |

各段階では先に利用者の操作を再現する試験を用意します。追加する動作が変更前に失敗し、変更後に合格することを確かめます。
既存の動作は変更前の結果と比較します。ビルドと試験を実行できる単位でコミットし、警告は原因を調べて解消します。
外部ライブラリを使うときは採用するバージョンの公式文書と公開APIのコメントを照合します。以下の新しいターゲット名とコマンドは実装後の使用例です。

## 第1段階　ビルドと配布用ファイルの準備

[Makefile](../../../Makefile)のGCC、C++20、C99、MinGWを使い、通常の`make`と`make windows-runtime`の動作を維持します。
まずLinux amd64とWindows x86_64で配布用ディレクトリを作り、そこから実行ファイルを直接起動します。

1. 配布形式、OS、CPU、ディストリビューション、リリースの有効な組み合わせを一か所に定義します。ビルド、依存ファイルの収集、CIのジョブ一覧と生成物の集計で使います。単独で対象外の組み合わせを指定すると、対象外であることを示して終了します。
2. オブジェクト、依存ファイル、Cppcheckのキャッシュ、配布用ディレクトリを構成ごとに分けます。現在固定している`__x86_64__`、`unix64`、`win64`、`_WIN64`を対象に合わせます。Windowsの依存パッケージとDLLの選択もCPUごとに分けます。
3. ホストでGitの履歴とタグを取得し、[既存のバージョン生成処理](../../../Makefile#L89-L111)と同じく[screw-up][screw-up]でfasriteとAzuriteのバージョン、Azuriteのリビジョンを確定します。全ビルドに同じ情報を渡し、パッケージのバージョン、ファイル名、イメージのタグ、`fasrite --version`を照合します。配布用のテンプレートの展開には`funcity`を使います。
4. LinuxはPodmanでビルド環境を用意します。[Debian 13][debian-images]を共通の基準にして、Ubuntu用debは[24.04と26.04の各環境][ubuntu-images]で作ります。ビルド用のNode.jsやテスト用のAzuriteを配布先のCPUで動かさずに済むようにします。
5. 配布用には通常版の実行ファイル、各形式に必要なライブラリ、[LICENSE](../../../LICENSE)、同梱する依存物のライセンスと通知を集めます。デバッグ情報は配布用のコピーから分離し、診断版、障害注入版、テストドライバー、証明書、保存データを含めません。

完了条件は2つの構成を並行してビルドしても出力が混ざらず、配布用の実行ファイルで3サービスの起動と読み書きができることです。
既存のLinux試験とWine試験を行い、再ビルド時にバージョンの変更が反映されることも確認します。

## 第2段階　LinuxでのI/O方式の自動選択

### 再現した問題

調査時のLinux amd64版はホスト上で3サービスとも起動しました。同じバイナリと必要なライブラリを読み取り専用でマウントし、一般ユーザーで動かすrootless Podman 4.9.3の標準設定で起動を試みました。
Debian 13のコンテナ内で`--version`は成功しましたが、`--inMemoryPersistence`でサーバーを起動すると次のエラーで終了しました。

```text
cardio: io_uring_queue_init failed: Function not implemented
```

[起動処理](../../../src/main.cpp#L33-L54)は引数の解析後に[LinuxのI/Oエンジン](../../../src/http.h#L25-L32)を初期化します。
[HTTPの送受信](../../../src/http.cpp)と[ストレージ](../../../src/storage.cpp)の両方が`io_uring`に依存するため、メモリ保存でも初期化が必要です。
[Dockerの標準seccompプロファイル][docker-seccomp]もカーネル呼び出しの`io_uring_setup`、`io_uring_enter`、`io_uring_register`を制限します。

### 起動時の判定

既存の`io_uring`を通常の経路として残し、制限があるときに使う代替経路を同じLinux実行ファイルに組み込みます。
起動時にキューの初期化と必要な操作の利用可否を調べます。コンテナ内かどうかやカーネルのバージョンだけでは判断できないためです。Windowsは従来のI/O完了ポート（IOCP）を使います。

| 判定結果 | 起動時の動作 |
|---|---|
| キュー作成、完了通知の登録、必要な操作の確認に成功 | 既存の`cardio::io_uring`を使う |
| 初期化時にシステムコールが未実装または拒否された場合（`ENOSYS`、`EPERM`、`EACCES`など）や必要な操作が未対応の場合 | 途中まで確保した資源を解放し、代替経路を選ぶ |
| メモリ不足、ファイル記述子の枯渇、判別できない初期化エラー | 原因を診断できるエラーを返す |
| 選択後のファイル権限エラー、書き込み失敗、同期失敗、ポート競合 | 従来のエラー処理を維持し、別の方式で同じ要求を再実行しない |

保存先の変更や待ち受けを始める前に方式を決め、以後は同じ方式を使います。`--debug`で選択結果と代替経路を使った理由を確認できるようにします。
通常の起動メッセージ、`--silent`、`--help`、`--version`の動作を保ちます。利用者による方式の指定、特権モード、seccompの無効化は不要とします。

### 実装と検証の順序

1. 標準設定のPodmanで起動失敗を再現し、ホスト上の成功例と対にします。試験では実際に選んだ方式を確認し、`io_uring`を検証するジョブで代替経路しか動かなかった場合にも検出できるようにします。
2. まずTCPの接続受付、受信、送信、一括送信を切り分けます。代替経路ではノンブロッキングソケットと[cardioのファイル記述子の待機][posix-fd]を組み合わせます。短い送受信、待機のキャンセル、相手の切断、無通信時の切断を検証し、メモリ保存の3サービスを動かします。
3. 次にファイルの作成、開閉、読み書き、サイズ取得、同期、名前変更、削除を切り分けます。通常ファイルではソケットのように読み書きの準備を待つだけではディスク処理の完了を確認できません。[libuvの非同期ファイル操作][libuv-fs]を候補に、[完了通知をcardioで待つ方法][libuv-loop]を試作します。採用前に処理の順序、キャンセル時のバッファ寿命、終了時の解放と各CPUの依存関係を確認します。
4. 両経路でストレージのロック、データと更新記録の同期順、スナップショットの公開、ディレクトリの同期を維持します。`--durability strict`と`group`で書き込み障害と強制終了を再現し、再起動後に読み出せる内容を比較します。一方の方式で保存したデータをもう一方で開く試験も双方向で行います。
5. [接続試験](../../../benchmarks/idle.ts)、[大容量GET](../../../benchmarks/get.ts)、[混在負荷](../../../benchmarks/mixed.ts)で、変更前と変更後の`io_uring`経路を同じ環境で比較します。代替経路も別に測り、処理量、応答時間、CPU時間、メモリ使用量を記録します。

完了条件は同じLinuxバイナリが実行環境に応じて両方の経路を選び、メモリ保存、ファイル保存、HTTPS、再起動、障害復旧の試験に合格することです。
初期化に失敗したときに資源を解放し、実行中のI/Oエラーを見落とさないことも確認します。

## 第3段階　Azuriteと同じ引数で使えるDockerイメージ

### 既定の起動とコマンドの置き換え

まず`make image`でLinux amd64用のイメージをPodmanのローカルストレージに作ります。
実行用イメージにはDebian slimを候補とし、fasrite、必要な共有ライブラリ、起動用コマンド、ライセンスを収録します。コンパイラー、Node.js、npm、Azurite本体は含めません。

[固定版AzuriteのDockerfile][az-docker]と[起動例][az-docker-usage]に合わせ、既定のコマンドを引数の配列で指定します。
コンテナ内で`/data`を保存用ボリュームとし、Blob、Queue、TableをそれぞれTCPの10000、10001、10002番で待ち受けます。
イメージの既定のコマンドでは全サービスの待ち受けアドレスを`0.0.0.0`にします。直接起動するCLIの既定値は`127.0.0.1`のままです。

| イメージ名の後ろの指定 | 実行するコマンド |
|---|---|
| 省略 | `fasrite -l /data --blobHost 0.0.0.0 --queueHost 0.0.0.0 --tableHost 0.0.0.0` |
| `fasrite` または `azurite` | `fasrite`に続く引数を渡す |
| `azurite-blob` | `fasrite --service blob`に続く引数を渡す |
| `azurite-queue` | `fasrite --service queue`に続く引数を渡す |
| `azurite-table` | `fasrite --service table`に続く引数を渡す |

互換コマンドはイメージ内だけに置きます。コマンドを明示した場合はAzuriteと同じく[既定のCMDを置き換えます][docker-cmd]。
既定の`-l /data`や他サービスのホスト指定を追加すると、[メモリ保存や単独サービスの指定と衝突します](../../../src/cli.cpp#L193-L224)。
引数をシェルで再解釈せず、空白を含むパスや`--accountConfigAsJson`のJSONもそのまま渡します。

### 利用例

以下では生成したイメージのローカル名を`localhost/fasrite:dev`とします。Dockerで試すときはPodmanからイメージを書き出し、Dockerに同じ名前で読み込んでおきます。ホスト側の公開先はループバックに限定しています。

```sh
podman run --rm --name fasrite \
  -p 127.0.0.1:10000:10000 -p 127.0.0.1:10001:10001 -p 127.0.0.1:10002:10002 \
  -v fasrite-data:/data localhost/fasrite:dev
```

Blobだけを起動する場合は既存のAzuriteの書き方を使えます。

```sh
docker run --rm -p 127.0.0.1:10000:10000 localhost/fasrite:dev \
  azurite-blob --blobHost 0.0.0.0 --inMemoryPersistence
```

保存先、診断ログ、ポート、APIバージョンの検査を指定する例です。

```sh
podman run --rm -v fasrite-work:/workspace \
  -p 127.0.0.1:7777:7777 -p 127.0.0.1:8888:8888 -p 127.0.0.1:9999:9999 \
  localhost/fasrite:dev azurite -l /workspace -d /workspace/debug.log \
  --blobHost 0.0.0.0 --blobPort 7777 --queueHost 0.0.0.0 --queuePort 8888 \
  --tableHost 0.0.0.0 --tablePort 9999 --loose --skipApiVersionCheck
```

### 互換性と停止処理

- [既存のCLI試験](../../../tests/cli.ts)を基に、短縮形、サービスごとのホスト・ポート・接続維持時間、ログ、`--extentMemoryLimit`、アカウント設定、証明書をマウントしたHTTPS、OAuth、`--disableProductStyleUrl`、`--disableTelemetry`を確かめます。
- [`AZURITE_ACCOUNTS`](../../../src/azure.cpp#L146-L190)で指定したアカウントによる要求と、`AZURITE_SKIP_API_VERSION_CHECK=true`の有無による応答の違いを確認します。資格情報や署名を試験ログに残しません。
- Docker Composeの`command`やTestcontainersのコマンド指定と同じ引数列で起動し、[起動メッセージ](../../../src/http.cpp#L795-L815)と実際の接続先を照合します。単独起動では他の2サービスが待ち受けていないことも確認します。
- 既存のAzuriteとfasriteでは保存形式が異なります。専用のボリュームを使い、[Azuriteのデータを検出したときの起動拒否](../../../src/main.cpp#L57-L70)を維持します。データ移行、`AZURITE_DB`による外部SQL保存、IPv6や一般のホスト名での待ち受けは今回の対象外です。
- [コンテナの先頭プロセスへのシグナル][docker-signals]を考慮し、起動用コマンドから本体に停止要求を届けます。SIGTERMで新規受付を止め、処理中のI/Oを完了またはキャンセルし、保存済みのデータを再起動後に読み戻します。通常停止と強制終了の試験を分けます。

完了条件は同じイメージをDockerとrootless Podmanの標準設定で実行し、各起動例でホストから対象サービスを利用できることです。
名前付きボリュームとホストディレクトリの両方で書き込みと再起動を確認します。`docker stop`と`podman stop`で強制終了を待たずに停止し、メモリ保存では再起動後にデータが残らないことも確かめます。

## 第4段階　展開して使えるportable ZIP

`make package-zip`でLinux amd64とWindows x86_64のZIPを作ります。ファイル名にバージョン、OS、CPUを含め、展開先の一つのディレクトリに実行に必要なファイルをまとめます。
[Windows実機試験用のZIP](../../../tests/rover/package.ts)はNode.jsやテストコードも含むため、配布用の収録ファイルは第1段階の一覧から選びます。

### Linux

手元のUbuntu 24.04でビルド済みの実行ファイルを`readelf`で調べたところ、`GLIBC_2.38`と`GLIBCXX_3.4.32`を参照していました。
CPUごとにビルド環境を固定し、実行ファイルと同梱ライブラリが要求するglibcの最低バージョンを調べます。配布対象で実行できるようにビルド環境を選び、動作を確認した環境を記録します。

OpenSSL、libxml2、liburing、jemalloc、代替I/Oの依存物などを再帰的に調べ、システムから読み込むものと同梱するものを決めます。
同梱するライブラリは実行ファイルの位置から相対的に解決します。開発機の絶対パスや利用者による`LD_LIBRARY_PATH`の設定には依存しません。
実行権限とライブラリのファイル名を展開後に確かめ、保存先や相対パスの基準を呼び出し元の作業ディレクトリに保ちます。

### Windows

[windows-runtime](../../../Makefile#L251-L253)を基に`fasrite.exe`と必要なDLLを同じディレクトリに置きます。
現在のx64版ではOpenSSL、libxml2、liblzma、libiconv、zlib、winpthreadsのDLLを収集しています。実行ファイルと各DLLの依存関係を調べ、必要なDLLがすべて対象CPU用であることを確認します。

完了条件は開発ツールのない環境でZIPを展開し、展開先を移動しても、空白を含む別の作業ディレクトリから起動して3サービスを使えることです。
HTTPとHTTPS、既定の保存先、`-l`で指定した保存先、再起動後の読み戻しを試します。以降のAppImage、NSIS、npmでは検証済みの配布用ファイルを再利用します。

## 第5段階　deb、AppImage、NSISの生成

各形式で1つずつ実際に利用できる配布物を完成させ、インストールや起動を確認してから次の形式へ進みます。

### deb

ファイル名にはfasriteのバージョン、ディストリビューション、リリース、debのアーキテクチャ名を順に入れます。
バージョン1.2.3のamd64版では次のようになります。

- Debian 13は`fasrite-1.2.3-debian-trixie-amd64.deb`
- Ubuntu 24.04は`fasrite-1.2.3-ubuntu-24.04-amd64.deb`
- Ubuntu 26.04は`fasrite-1.2.3-ubuntu-26.04-amd64.deb`

1. `make package-deb`でDebian 13、Ubuntu 24.04、Ubuntu 26.04のamd64版を順に生成します。ディストリビューションとリリースをファイル名で識別できるようにします。Ubuntuのi386はビルド、依存解決、インストール試験のいずれにも加えません。
2. `/usr/bin/fasrite`とライセンス情報を配置します。共有ライブラリは各リリースのパッケージを使い、[dpkg-shlibdeps][deb-deps]で対象環境の依存関係を算出します。ビルド用のヘッダーやコンパイラーを実行時の依存関係に含めません。
3. リリースごとに新しい環境でaptからローカルのdebをインストールし、依存解決、起動、更新、削除を試します。更新前に保存したデータを更新後に読み、削除後も利用者が指定したディレクトリの内容が残ることを確認します。

### AppImage

`make package-appimage`でLinux amd64用のAppImageを作ります。[AppDir][appimage-overview]に実行ファイル、依存ライブラリ、ライセンス、起動用の`AppRun`、デスクトップエントリーとアイコンを配置します。
[appimagetool][appimagetool]とCPU別ランタイムの取得元、バージョン、ハッシュを固定します。riscv64用のランタイムは取得しません。

実行権限を付けたAppImageをCLIとして直接起動し、引数、標準入出力、作業ディレクトリ、終了コードを確認します。
ファイルシステムをマウントするFUSEが利用できる環境で直接実行し、展開して実行する場合も別に検証します。保存データは読み取り専用のイメージの外に置きます。

### NSIS

`make package-nsis`でWindows x86_64用のインストーラーを作ります。標準ではユーザー単位でインストールし、`fasrite.exe`とDLLを配置します。
PATHへの登録、サイレントインストール、更新、アンインストールに対応します。更新時にPATHを重複登録せず、削除時にはインストーラーが追加した項目だけを取り除きます。

Wineで自動試験を行い、Windows固有のインストール動作や新しい端末でのコマンド検索は[agent-roverによる実機試験](../../../tests/rover/run.ts)で確認します。実機試験では作業用のインストール先を使い、終了後に元の状態に戻して接続を解放します。

完了条件は3リリースのdeb、AppImage、NSISの各配布物から起動し、3サービスで保存と読み戻しに成功することです。
インストーラーの更新・削除やAppImageの入れ替えで利用者の保存データが失われないことも確認します。

## 第6段階　npmでのグローバルインストール

利用者はAzuriteと同じ手順でインストールし、`fasrite`を起動できます。最初はLinux amd64とWindows x86_64で次の操作を確かめます。

```sh
npm i -g fasrite
fasrite --version
fasrite -l ./fasrite-data
```

### パッケージ構成

ルートの[package.json](../../../package.json)はテスト用の非公開パッケージ`fasrite-tests`として維持します。
`make package-npm`は配布用のディレクトリで`screw-up pack`を1回実行します。
バージョン1.2.3で生成するnpmアーカイブは`artifacts/fasrite-1.2.3.tgz`の1個です。
OSやCPUを指定しても、npmアーカイブには次の4環境の実行ファイルと依存ライブラリ、ライセンスをすべて収録します。

| アーカイブ内の配置先 | 実行環境 |
|---|---|
| `bin/linux-x64/` | Linux amd64、glibc |
| `bin/linux-arm64/` | Linux arm64、glibc |
| `bin/win32-ia32/` | Windows x86 |
| `bin/win32-x64/` | Windows x86_64 |

1. TypeScriptとViteでCLIランチャーを作り、[package.jsonの`bin`][npm-fields]に`fasrite`として登録します。Linux i686、armv7l、riscv64用の実行ファイルは収録しません。
2. ランチャーは起動時にNode.jsのOSとCPUに対応する本体を選び、引数、作業ディレクトリ、環境変数、標準入出力を引き継ぎます。終了コードを呼び出し元に返し、Ctrl+Cや終了要求の後に子プロセスを残しません。
3. インストール時のコンパイルや追加のダウンロードは行いません。未対応環境と、対応する実行ファイルが欠けている場合を区別し、対象環境と対処方法を表示して終了します。
4. 第7段階のWindows x86の検証には[Node.js 22の32ビット版][node22]を使います。[Node.js 23以降はWindows x86用の公式バイナリを提供していません][node-platform]。ランチャーの最低要件は動作を検証したNode.jsのバージョンに基づいて決めます。

### インストール試験

テスト専用のローカルレジストリに`fasrite`だけを登録します。
テスト用のnpm設定とグローバルインストール先を一時ディレクトリに分け、作業者の既存の`fasrite`やグローバル設定を使わないようにします。

- 新しい端末で`fasrite --help`、`fasrite --version`、3サービスの起動、読み書き、停止を確認します。空白を含むパス、JSON引数、誤ったオプションでのエラーも直接実行した結果と比較します。
- npmのスクリプトを無効にしてインストールし、取得したアーカイブが1個であることを確かめます。空のキャッシュを使い、`npm i -g ./artifacts/fasrite-1.2.3.tgz --offline --omit=optional --ignore-scripts`でもインストールして起動できることを確認します。
- `npm update -g fasrite`の前後でランチャーと本体のバージョンが一致し、`npm uninstall -g fasrite`でコマンドが消え、利用者の保存先が残ることを確認します。

完了条件は`npm i -g fasrite`だけで対象の本体が入り、通常の`fasrite`コマンドとして使えることです。
公開前に`fasrite`というパッケージ名を使う権限を改めて確認します。

## 第7段階　全CPUへの展開とイメージの統合

### CPUごとのビルドと実行

1. Linux arm64で、amd64と同じ各形式の生成と起動を確認します。続いてarmv7l、riscv64、i686の順に、配布対象の表にある形式をCPUごとに完成させます。ビルド環境内で動かすツールと対象CPU用のライブラリを分け、`pkg-config`がホスト用のライブラリを選んでいないことも調べます。
2. Linux i686とarmv7l、Windows x86では32ビットの`size_t`と64ビットのファイル位置を区別します。[範囲取得](../../../src/extents.cpp)と[ファイルの読み書き](../../../src/storage.cpp)に32ビットで表せる範囲を超えた位置での試験を加え、長さやオフセットが切り詰められないことを確かめます。全CPUで[CRC64](../../../src/crc64.cpp)の結果を照合します。
3. Windows x86は`i686-w64-mingw32`のMinGWと[MSYS2のmingw32パッケージ][mingw32]を使います。[x64用のハッシュ一覧](../../../windows-packages.sha256)とは別に取得物を固定します。調査時にx86用MinGWで`src`のC++ファイル18個の構文検査に成功しました。リンク、DLLの読み込み、起動はこの段階で確認します。
4. Windows x86のZIP、NSIS、npmを順に検証します。Wineでの結果とWindows実機での結果を分け、Windows x64上で32ビット版を動かした場合にはOSとプロセスの両方のCPUを記録します。

別のCPUでの生成にはクロスコンパイルや[QEMUのユーザーモード][qemu]を利用できます。
試験では実機、仮想マシン、ユーザーモードエミュレーションを区別し、カーネルと実際に選ばれたI/O方式を記録します。
エミュレーションで代替経路だけを確認できた場合には、`io_uring`の動作を確認できる環境で別に検証します。

### Podmanでのマルチアーキテクチャイメージ

[Podmanのビルド機能][podman-build]で各CPUのイメージを生成します。
同じタグから実行環境に合うイメージを選べるように、[マニフェストリスト][podman-manifest]に複数のイメージの識別子と対象CPUを登録します。

1. `linux/amd64`、`linux/arm/v7`、`linux/arm64`、`linux/riscv64`の各イメージで、収録した実行ファイルのCPUとイメージの設定を照合します。ARMの32ビット版には`v7`を指定します。
2. 対象CPUごとに第3段階の起動、読み書き、保存、停止を試してから1つのタグにまとめます。マニフェストの内容を調べ、重複や欠落、`linux/386`やWindows用イメージの混入を検出します。
3. 試験用のローカルレジストリで同じタグからの自動選択とプラットフォームを指定した取得を検証します。DockerとPodmanで取得したイメージを起動し、本体のバージョン、CPU、実際の応答を確認します。

完了条件は全対象で配布形式ごとの動作確認が終わり、4種類のLinuxイメージを同じタグで取得できることです。
実行環境を用意できなかった項目は未検証として残し、ビルドの成功と区別します。

## 第8段階　CIと全体試験

### 配布物の生成

[既存のCI](../../../.github/workflows/ci.yml)の通常ビルド、診断、Wine、標準アロケーターの試験を維持します。
配布用のジョブではGitの履歴、タグ、固定したサブモジュールを取得し、第1段階で決めたバージョンとソースのリビジョンを全ジョブで照合します。
日常の変更では代表構成の生成と起動を検査し、全構成は手元とCIの手動実行から再現できるようにします。

| コマンド案 | 全構成で期待する成果物 |
|---|---|
| `make package-deb` | Debian 13用5個、Ubuntu 24.04用4個、Ubuntu 26.04用4個の計13個 |
| `make package-appimage` | Linux用4個 |
| `make package-nsis` | Windows用2個 |
| `make package-zip` | Linux用5個、Windows用2個の計7個 |
| `make package-npm` | CLIと4環境の実行ファイルを含むnpmアーカイブ1個 |
| `make image` | Linux用4イメージと1つのマニフェストリスト |
| `make package-all` | 上記の全形式とイメージ、バージョンと対象の一覧、ファイルのSHA-256、イメージのダイジェスト |

個別ターゲットではOS、CPU、ディストリビューションを指定して対象を絞れるようにします。
配布物の保存先はリポジトリ直下の`artifacts/`、試験ログの保存先は`build/plan8/`です。
CIで分担して生成したファイルを集める際に、別のリビジョンや前回の出力が混入していないことを確認します。
合計数だけで判定せず、冒頭の表から期待する組み合わせと実際のファイル名、パッケージのメタデータ、実行結果を照合します。

### 回帰試験

実装に着手する時点で基準となる試験結果を保存します。最後に同じ条件で次のコマンドを実行し、各段階で追加した試験と配布物からの起動試験も含めて判定します。
時間のかかる処理ではログと終了状態を保存し、3分を超える見込みのときはタイマーを使って完了を確認します。

```sh
make
make cppcheck
make test
make ALLOCATOR=system test
make test-simd
make test-asan
make test-ubsan
make test-valgrind
make windows-tests
make test-wine
make test-windows-rover
make inventory
MODE=memory make compatibility-all
MODE=file make compatibility-all
make compatibility-report
make package-all
```

Linuxの両I/O方式で通信と永続化の試験を行い、方式ごとに結果を分けて保存します。SIMDの切り替え試験はx86_64で行います。
Windows実機を使う`make test-windows-rover`は手元で実行し、試験が終わり次第実機を解放します。

[Plan7の公式テスト集計](plan7-results.md)ではメモリ保存で1,600件、ファイル保存で1,616件に合格しました。既知の未対応とSKIPがあり、両モードの`make compatibility-all`は終了コード2でした。
一方の結果にかかわらず両モードと[集計](../../../tests/compatibility/runner/summary.ts)を実行し、宣言位置、ケース名、実行先と判定を比較します。
新しい失敗、合格ケースの消失、未対応やSKIPの増加、結果の欠落を調べます。

### Plan8の完了条件

- 配布対象の表と成果物が一致し、Ubuntu i386を含む対象外の配布物や依存指定がありません。
- 各配布物を開発環境から切り離して起動し、バージョン、3サービスの読み書き、停止、再起動後のデータを検証しています。
- npmの4環境で同じアーカイブを使い、`npm i -g fasrite`でもローカルファイルからのインストールでも`fasrite`を起動できます。更新と削除にも成功しています。
- Dockerとrootless Podmanの標準設定で、Azuriteと共通の起動例、単独サービス、独自の引数、永続化とメモリ保存が動作しています。
- Linuxで両I/O方式の自動選択と障害復旧を確認し、既存の`io_uring`経路の性能比較とWindowsの回帰試験を終えています。
- 外部へ公開せずに生成と検証を再現できます。実行ログは`build/plan8/`にまとめ、実装後に`plan8-results.md`で各段階の合否、未検証の環境、残る制約を報告します。

[azurite]: https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d
[cardio]: https://github.com/kekyo/cardio/tree/4796dd839a9a7b8b46ad2f622834d44a33261c98
[debian-arch]: https://www.debian.org/releases/trixie/release-notes/whats-new.en.html#supported-architectures
[debian-images]: https://github.com/docker-library/official-images/blob/master/library/debian
[ubuntu-images]: https://github.com/docker-library/official-images/blob/master/library/ubuntu
[screw-up]: https://github.com/kekyo/screw-up
[docker-seccomp]: https://docs.docker.com/engine/security/seccomp/
[posix-fd]: https://github.com/kekyo/cardio/blob/4796dd839a9a7b8b46ad2f622834d44a33261c98/docs/ja/posix-fd.md
[libuv-fs]: https://docs.libuv.org/en/v1.x/fs.html
[libuv-loop]: https://docs.libuv.org/en/v1.x/loop.html#c.uv_backend_fd
[az-docker]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/Dockerfile
[az-docker-usage]: https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/README.md#run-azurite-v3-docker-image
[docker-cmd]: https://docs.docker.com/reference/dockerfile/#cmd
[docker-signals]: https://docs.docker.com/reference/cli/docker/container/run/#attach
[deb-deps]: https://www.debian.org/doc/debian-policy/ch-sharedlibs.html#generating-dependencies-on-shared-libraries
[appimage-overview]: https://docs.appimage.org/introduction/software-overview.html
[appimage-runtime]: https://github.com/AppImage/type2-runtime/blob/main/.github/workflows/build.yaml
[appimagetool]: https://github.com/AppImage/appimagetool
[npm-fields]: https://docs.npmjs.com/cli/v11/configuring-npm/package-json/
[node22]: https://github.com/nodejs/node/blob/v22.x/BUILDING.md
[node-platform]: https://nodejs.org/en/blog/migrations/v22-to-v24#platform-support
[mingw32]: https://repo.msys2.org/mingw/mingw32/
[qemu]: https://www.qemu.org/docs/master/user/main.html
[podman-build]: https://docs.podman.io/en/latest/markdown/podman-build.1.html#platform-os-arch-variant
[podman-manifest]: https://docs.podman.io/en/latest/markdown/podman-manifest-create.1.html
