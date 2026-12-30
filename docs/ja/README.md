# fasrite

fasrite は Azure Storage の Blob、Queue、Table を手元で試せる、開発中のエミュレーターです。[Azurite 3.38.0](https://github.com/Azure/Azurite/tree/b84d407df0df5901a4ab8cb2141db6bbde408d8d) の統合コマンドを互換性の基準にしています。

## 起動

`fasrite` を引数なしで実行すると、現在のディレクトリにデータを保存します。既定の接続先は Blob が `http://127.0.0.1:10000`、Queue が `http://127.0.0.1:10001`、Table が `http://127.0.0.1:10002` です。開発用アカウントを使う場合は、Azure SDK の接続文字列に `UseDevelopmentStorage=true` を指定できます。

保存先を指定してアクセスログを止める例です。Azurite で使っていたディレクトリとは別の場所を指定してください。保存形式が異なるため、既存データを引き継ぐことはできません。

```sh
fasrite -s -l ./data --blobPort 11000 --queuePort 11001 --tablePort 11002 --disableTelemetry
```

終了時にデータを破棄する場合は、メモリ保存を選びます。次の例では Blob と Queue の本文を合わせて 64 MiB まで保持し、診断ログだけをファイルに追記します。既定の上限は物理メモリの半分です。Table の行と管理情報はこの上限に含まれません。

```sh
fasrite --inMemoryPersistence --extentMemoryLimit 64 -d ./logs/debug.log --disableTelemetry
```

## Azurite から切り替えるとき

- `fasrite --help` でオプションを確認できます。`--blobHost`、`--queueHost`、`--tableHost` に指定できるのは IPv4 アドレスか `localhost` です。各サービスのポートに 0 を指定すると、起動時に実際のポートが表示されます。
- `--silent` を指定しても起動通知、エラー、`--debug FILE` の記録は残ります。fasrite はテレメトリーを送信しません。
- HTTPS には `--cert CERT.pem --key KEY.pem` または `--cert CERT.pfx --pwd PASSWORD` を指定します。パスワードはコマンド履歴やプロセス一覧に残ることがあります。`--oauth basic` には HTTPS が必要です。
- `--loose` は一部の未対応の Blob ヘッダーと Append Blob 作成時の本文を許容します。`--disableProductStyleUrl` を指定するとアカウント名を URL のパスから読み取ります。
- `--service queue --port 0` などは fasrite 固有の指定です。`--port` はサービス別のポートと併用できません。

Linux ではサブモジュールを取得してから GCC、Make、pkg-config、Cppcheck、liburing、OpenSSL、libxml2 の開発パッケージを用意し、`make` で `build/fasrite` を作成します。実行には io_uring を使える環境が必要です。

## メモリの割り当てを選ぶ

Linux の既定はシステム標準のメモリアロケーターです。`make ALLOCATOR=system` で標準版の `build/fasrite` を作成できます。

多数の断片に分かれた Blob の取得と更新を繰り返す場合は、[jemalloc](https://jemalloc.net/) の開発パッケージを入れて `make ALLOCATOR=jemalloc` を実行すると、`build/jemalloc/fasrite` を試せます。多数の接続を閉じた後のメモリ使用量は標準版より多くなる場合があります。

[English](../../README.md) · [MIT ライセンス](../../LICENSE)
