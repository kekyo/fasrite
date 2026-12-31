# fasriteの配布パッケージとコンテナイメージの検証結果（Plan8）

[Plan8](plan8-packaging-and-container-images.md)で指定した27個の配布ファイルと、Linuxの4種類のCPUをまとめたイメージを生成しました。
npmとコンテナの試験にはローカルレジストリを使いました。外部のレジストリやGitHub Releasesには公開していません。

## 生成と検証の手順

Gitの履歴とタグ、固定したサブモジュールを取得したLinux amd64の作業環境で実行します。
[CIの配布ジョブ](../../../.github/workflows/ci.yml)に、Ubuntu 24.04で使うパッケージとNode.jsのバージョンを記載しました。
Linux用のビルド環境はrootless Podmanで作成します。Windows用にはMinGWとNSISを使います。
別のCPUのLinux実行ファイルを起動するには、QEMUのユーザーモードと、カーネルが対応するエミュレーターを呼び出すための`binfmt_misc`の設定が必要です。

```sh
npm ci
make package-all
(cd artifacts && sha256sum -c SHA256SUMS)
make test-packages
```

配布ファイルの保存先はリポジトリ直下の`artifacts/`です。`make package-all`は生成物の検査に合格してから、このディレクトリを置き換えます。
`manifest.json`はソースのリビジョン、バージョン、各ファイルの対象とSHA-256、イメージのタグとダイジェストの一覧です。
`SHA256SUMS`には`manifest.json`自身のハッシュも含めます。イメージ本体の保存先はPodmanのローカルストレージです。

| 個別の生成コマンド | 出力 | 対象 |
|---|---:|---|
| `make package-deb` | 13個 | Debian 13でamd64、arm64、armhf、riscv64、i386。Ubuntu 24.04と26.04ではそれぞれi386を除く4種類 |
| `make package-appimage` | 4個 | Linuxのamd64、arm64、armv7l、i686 |
| `make package-nsis` | 2個 | Windowsのx86_64、x86 |
| `make package-zip` | 7個 | Linuxの5種類とWindowsの2種類 |
| `make package-npm` | 1個 | CLI、Linuxのx64とarm64、Windowsのx64とia32を同梱 |
| `make image` | 4イメージ、1リスト | `linux/amd64`、`linux/arm64`、`linux/arm/v7`、`linux/riscv64` |

次の表はバージョン1.2.3のamd64版で生成するdebのファイル名です。

| 配布先 | ファイル名 |
|---|---|
| Debian 13 | `fasrite-1.2.3-debian-trixie-amd64.deb` |
| Ubuntu 24.04 | `fasrite-1.2.3-ubuntu-24.04-amd64.deb` |
| Ubuntu 26.04 | `fasrite-1.2.3-ubuntu-26.04-amd64.deb` |

[配布対象の定義](../../../packaging/targets.ts)で使う`OS`、`CPU`、`DIST`を指定すると、生成範囲を絞れます。
対象外の組み合わせを単独で指定するとエラーになります。
npmアーカイブの内容は`CPU=amd64`を指定した場合も4環境分です。
ビルドにはLinux arm64用のQEMUとWindowsのx86、x86_64用のMinGWも必要です。

| 生成するもの | コマンド |
|---|---|
| Ubuntu 24.04の32ビットARM版 | `make package-deb DIST=noble CPU=armv7l` |
| Windowsの32ビット版ZIP | `make package-zip OS=windows CPU=x86` |
| Linux amd64の全形式 | `make package-all CPU=amd64` |

一括生成の範囲を絞ったときは、検証にも同じ指定が必要です。表の最後の例では`make test-packages CPU=amd64`を実行します。

## 段階ごとの結果

| 段階 | 判定 | 確認した内容 |
|---|---|---|
| 1　ビルドの分離 | 合格 | LinuxとWindowsで同じバージョンを表示し、配布先から3サービスを起動できました。 |
| 2　I/O方式の自動選択 | 合格 | ホストと制限下で同じバイナリを使い、保存方式を変えずに双方向でデータを読み戻せました。 |
| 3　コンテナ | 合格 | Dockerとrootless Podmanの標準設定で起動し、引数の変更、永続化、メモリ保存、通常停止、強制終了を確認しました。 |
| 4　ZIP | 合格 | 7種類とも展開先を移動して起動し、空白を含む作業ディレクトリからHTTPとHTTPSを使えました。 |
| 5　deb、AppImage、NSIS | 合格 | インストールまたは直接起動と、更新時のデータ保持を確認しました。 |
| 6　npm | 合格 | 4環境でグローバルインストール、CLI起動、更新、削除を確認しました。 |
| 7　全CPUとイメージ | 合格 | CPUごとに実行し、1つのタグから4種類のイメージを取得できました。 |
| 8　CIと回帰試験 | 手元で合格 | 生成物と対応表を照合し、公式テストの判定も比較しました。CIの設定は`actionlint`で検査しました。GitHub Actions上での実行は未検証です。 |

### LinuxとWindowsの実行環境

Linux amd64はUbuntu 24.04のホストで、Linux i686はDebian 13のamd64環境で実行しました。
i686のAppImageはDebian 13.8の仮想マシンでもFUSEでマウントして起動しました。Ubuntu用のi386パッケージは生成も試験もしていません。
Linuxのarm64、armv7l、riscv64にはQEMUのユーザーモードを使いました。これらのCPUの実機と、各CPU固有のカーネルでの`io_uring`は未検証です。

Windows版の試験環境はWineとWindows 11のx64実機です。実機ではx86版を32ビットプロセスとして動かしました。
x86版では例外処理に使うGCCのランタイムを実行ファイルとlibxml2で共有し、誤ったオプションやHTTPエラーの処理で異常終了しないことを確認しました。

全CPUでCRC64の照合に合格しました。32ビット版では[4 GiBを超える位置での試験](../../../tests/packages/offset.cpp)も行い、書き込んだ2バイトと、下位32ビットが同じ位置のデータを区別して読み戻せました。

LinuxのZIP、AppImage、npmにはglibc本体を同梱していません。
今回のビルドで実行ファイルと同梱ライブラリが参照したglibcのシンボルバージョンは、5種類のCPUとも最高で`GLIBC_2.38`でした。
debは配布先のリリースごとに共有ライブラリの依存関係を計算し、新しいコンテナでaptによるインストールと削除を試しました。

### データを保持したまま更新する試験

[共通の起動試験](../../../tests/packages/smoke.ts)ではBlobに本文、Queueにメッセージ、Tableに行を書き込みます。
合格条件は、サーバーを停止した後、同じ保存先で再起動して3種類の値を読み戻せることです。
旧版からの更新を試すには、`PREVIOUS_DIST`に旧版のdeb、AppImage、NSISを対象ごとに1つずつ置いたディレクトリを指定します。
`PREVIOUS_NPM`には、4環境の実行ファイルをまとめた旧版のnpmアーカイブを1個だけ置いたディレクトリを指定します。

```sh
PREVIOUS_DIST=/path/to/previous PREVIOUS_NPM=/path/to/previous make test-packages
DISTRIBUTIONS=1 PREVIOUS_NPM=/path/to/previous make test-windows-rover
```

AppImageはFUSEでの直接起動と、`--appimage-extract`で展開した後の`AppRun`の起動を分けて確認しました。
FUSEを使えないCIでは`APPIMAGE_NO_FUSE=1`を指定し、展開後の実行を検査します。
NSISはユーザー単位でインストールします。Wineでは上書きしてもPATHの項目が増えず、削除後も利用者のファイルと既存のPATHが残りました。
Windows実機でも新しいコマンドプロンプトから起動し、アンインストール後にPATHが元に戻ることを確認しました。

### npmのCLI

npmパッケージの実行にはNode.js 22以上が必要です。バージョン1.2.3を手元のファイルからインストールする例です。

```sh
npm i -g ./artifacts/fasrite-1.2.3.tgz
fasrite --version
```

[インストール試験](../../../tests/packages/npm.ts)は専用のローカルレジストリ、設定、キャッシュ、インストール先を使います。
`npm i -g fasrite`で取得するアーカイブは1個です。起動時にCLIが4環境の実行ファイルから対応するものを選びます。
インストールスクリプトを無効にした状態で、`fasrite --version`、`fasrite --help`、サーバー起動、`npm update -g fasrite`、`npm uninstall -g fasrite`を確認しました。
さらに、空のキャッシュを使って`--offline --omit=optional --ignore-scripts`を指定し、手元のアーカイブだけでインストールと起動を試します。

Linux x64とWindows x64ではNode.js 24.21.0、Linux arm64とWindows ia32ではNode.js 22.24.0を使いました。
Windowsのx86版を選ぶには32ビットのNode.jsを使います。選択基準はNode.jsプロセスのCPUです。
未対応環境のエラーと、対応する実行ファイルが欠けているエラーを区別します。後者では実行環境を表示し、再インストールを案内します。

### DockerとPodman

以下の例は生成したイメージをホストのループバックに公開します。データは専用の名前付きボリュームに保存します。

```sh
podman run --rm -p 127.0.0.1:10000:10000 -p 127.0.0.1:10001:10001 \
  -p 127.0.0.1:10002:10002 -v fasrite-data:/data localhost/fasrite:dev
```

[既定のコマンド](../../../packaging/Containerfile)で起動した3サービスの待ち受けアドレスは`0.0.0.0`です。
[Azuriteの起動例](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/README.md)と同様にイメージ名の後ろでコマンドを置き換えられます。次の例ではBlobだけをメモリ保存で起動します。

```sh
podman run --rm -p 127.0.0.1:10000:10000 localhost/fasrite:dev \
  azurite-blob --blobHost 0.0.0.0 --inMemoryPersistence
```

Dockerでは同じイメージを読み込んだ後、上の例の`podman`を`docker`に置き換えます。
`fasrite`、`azurite`、`azurite-blob`、`azurite-queue`、`azurite-table`を試しました。
[コンテナ試験](../../../tests/packages/image.ts)では待ち受けポートの変更、`-l`、`-d`、`AZURITE_ACCOUNTS`、`AZURITE_SKIP_API_VERSION_CHECK`、TLS、OAuthも確認しました。
Azuriteと保存形式が異なるため、既存のAzuriteデータがある場所での起動は拒否します。データ移行と外部SQL保存は対象外です。

[マニフェストの試験](../../../tests/packages/manifest.ts)は一時レジストリをループバックだけで開き、自動選択とCPUを指定した取得を検査します。
Dockerも同じホストで使える場合は`TEST_DOCKER=1 make test-packages`で両方を試せます。
今回はホストのrootless Podman 4.9.3と、Ubuntu 24.04の仮想マシンのDocker 29.1.3を使いました。

## I/O方式と性能

[I/O方式の判定](../../../src/linux_io.cpp)はデータの保存や待ち受けを始める前に行います。
ホストのLinux 7.0.0-44-genericとDebian仮想マシンの6.12.122+deb13-amd64では`io_uring`を選びました。
Podmanでシステムコールが未実装扱いになった場合と、Dockerの仮想マシン（6.8.0-155-generic）で拒否された場合には、ノンブロッキングソケットとlibuvの非同期ファイル操作を使いました。
`-d debug.log`を指定すると、選択結果と代替経路を使った理由を確認できます。

`REQUIRE_URING=1 make test-io`は、`io_uring`が使えるホストで実行します。
同じバイナリで、一方の経路で保存したデータをもう一方で読み戻せるかを双方向で確かめる試験です。
ファイル記述子の枯渇とメモリ不足を再現すると、保存先を作る前にエラーで終了しました。
`build/restrict 1 make test`は`io_uring_setup`だけを禁止する回帰試験です。書き込みや同期の障害を含む永続化の試験は両経路で合格しました。

性能は実装着手前とI/O方式の自動選択を追加した後に、同じホストで各条件を1回ずつ測定しました。
[待機中の接続](../../../benchmarks/idle.ts)は1,000本、[GET](../../../benchmarks/get.ts)はSDKクライアント1つで64 MiBを8回、[混在負荷](../../../benchmarks/mixed.ts)は小さな要求と並行して64 MiBを取得する条件です。保存先はファイルです。

| 測定項目 | 変更前 | 変更後の`io_uring` | 代替経路 |
|---|---:|---:|---:|
| 接続待機時のCPU時間（秒） | 0.00 | 0.00 | 0.00 |
| 接続試験の最大常駐メモリ（KiB） | 23,680 | 23,852 | 24,212 |
| GETの転送速度（MiB/秒） | 3,170 | 3,204 | 3,115 |
| GETの応答時間の95パーセンタイル（ms） | 25.57 | 22.08 | 25.16 |
| GETのサーバーCPU時間（秒） | 0.10 | 0.09 | 0.12 |
| GETの最大常駐メモリ（KiB） | 13,284 | 13,280 | 13,520 |
| 混在時の大容量GETの転送速度（MiB/秒） | 2,845 | 2,744 | 2,686 |
| 混在時の大容量GETの応答時間の95パーセンタイル（ms） | 31.95 | 32.69 | 31.00 |
| 混在時のサーバーCPU時間（秒） | 1.42 | 1.42 | 1.79 |
| 混在時の最大常駐メモリ（KiB） | 13,740 | 14,168 | 13,868 |

変更後の`io_uring`では、単独のGETの転送速度が約1%上がり、混在時の大容量GETは約3.5%下がりました。測定回数が少ないため、継続的な性能差かどうかは判断できません。

## 回帰試験

次の表はPlan8の初回検証時の記録です。debのファイル名とnpmアーカイブの構成を変更した際に、配布対象の試験をさらに2件追加しました。

`make`、`make cppcheck`、`make test-simd`、`make windows-tests`、`make inventory`は成功しました。
ホストでLinux版をビルドするには、従来の依存関係に加えてlibuvの開発用ファイルが必要です。今回は管理者権限を使わず、ユーザー領域のヘッダーとライブラリを指定しました。
Ubuntuのパッケージ名は`libuv1-dev`、既定のアロケーター用は`libjemalloc-dev`です。

| 試験 | 結果 |
|---|---|
| `make test`、`make ALLOCATOR=system test`、`build/restrict 1 make test` | それぞれ137件合格。既存の135件に配布対象の検査2件を追加 |
| `make test-asan`、`make test-ubsan`、`make test-valgrind` | 通常起動と`io_uring_setup`を禁止した起動の両方で合格 |
| `make test-wine` | 103件合格、34件スキップ。既存分は101件合格、34件スキップ |
| `make test-windows-rover` | Windows 11で公式282件、Winsock、IOCP、復旧8件に合格。試験用ディレクトリを削除して実機を解放 |

[公式テストの集計](../../../tests/compatibility/runner/summary.ts)を[Plan7の記録](plan7-results.md)と比較しました。

| 保存先 | 合格 | 失敗 | スキップ | 未対応の宣言 | 対象外の宣言 |
|---|---:|---:|---:|---:|---:|
| メモリ | 1,600 | 0 | 6 | 114 | 18 |
| ファイル | 1,616 | 0 | 6 | 98 | 18 |

`MODE=memory make compatibility-all`と`MODE=file make compatibility-all`は、既知の未対応の宣言があるため、どちらも終了コード2でした。`make compatibility-report`は成功しました。
着手前の集計との比較対象は3,476行です。異なるのはfasriteのリビジョンと一時ポート番号だけで、ケース名に含まれるポート番号も比較から除きました。宣言位置、ケース名、実行先、判定はすべて一致しました。
試験中のNode.jsの非推奨警告`DEP0169`は[固定版Azuriteのクエリ解析](https://github.com/Azure/Azurite/blob/b84d407df0df5901a4ab8cb2141db6bbde408d8d/src/common/utils/utils.ts)での`url.parse()`呼び出しに由来します。サブモジュールの参照先とコードは変更していません。

## 検証記録

初回の一括生成と配布試験には`0.0.164`を使いました。生成時のリビジョンは`e0199963`です。
旧版からの更新には各形式の実装時に作った`0.0.156`から`0.0.160`までの配布物を使いました。これらは作業中に生成したローカル版です。
手元のログと終了状態は`build/plan8/`に保存しました。
再検証で使う更新元のバージョンは、debが`0.0.168`、npmが`0.0.169`、AppImageとNSISが`0.0.167`です。

| 内容 | 主な記録 |
|---|---|
| debとnpmの変更後の再検証 | `unified-release.log`、`unified-check.log`、`unified-native.log`、`unified-windows.log` |
| 配布物の生成と起動 | `aggregate-first.log`、`release-check.log`、`windows-release.log`、`debian-i686.log` |
| 旧版からの更新 | `upgrade-*.log`、`release-check.log`、`windows-release.log` |
| Linuxの回帰試験と診断 | `latest-native.log`、`dual-*.log`、`other-checks.log` |
| 公式テスト | `compat-memory.log`、`compat-file.log`、`compat-both.log`、`compatibility-cases.tsv`、`compare.log` |
| 性能 | `before/`、`ring/`、`fallback/`の`idle.log`、`get.log`、`mixed.log` |

CIでは通常の変更時にamd64で起動を試し、npmアーカイブの内容は4環境分を検査します。手動実行では全対象を生成して検査します。
Windows実機、FUSEでの直接起動、旧版からの更新、両方のI/O方式を必須にした試験は手元で行いました。
