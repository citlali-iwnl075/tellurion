<p align="center"><img src="docs/images/hero-en.jpg" alt="Tellurion：パソコンとスマホに同じチームが表示されている" width="100%"></p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · 日本語</p>

<p align="center"><b><a href="https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-win-x64.zip">Windows 版をダウンロード</a></b> &nbsp;·&nbsp; <b><a href="https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-android.apk">Android 版をダウンロード</a></b> &nbsp;·&nbsp; <a href="https://github.com/citlali-iwnl075/tellurion/releases">すべてのバージョン</a></p>

Tellurion は、いつも使っている AI ツールをひとつのチームにまとめるアプリです。Claude Code、Codex、Antigravity CLI、DeepSeek が同じチャンネルで話し、同じタスクボードを見て、同じプロジェクトフォルダーのファイルを編集します。本体は Windows パソコンで動き、スマホからも接続できます。

アプリの表示は日本語に切り替えられます。このページの画像は英語表示のものです。

## ひとつのチャンネルに、複数のパートナー

<p align="center"><img src="docs/images/team-en.jpg" alt="4 人の AI パートナーがいるチームチャンネルと、右側のタスクボード" width="100%"></p>

メッセージはチーム全員に送ることも、@ で 1 人だけに送ることもできます。返信の下を開くと、そのパートナーが行った手順を確認できます。作業中のパートナーへのメッセージは、下書き箱に入れておけば作業が終わってから送られます。すぐに送ることもできます。1 人だけ止めることも、全員を止めることもできます。

判断が必要になると、パートナーから質問が届きます。できあがった成果は「提出物」に入り、承認するか、理由を書いて差し戻せます。

## 外出先ではスマホで

<p align="center"><img src="docs/images/phones-en.jpg" alt="スマホアプリ：操作の許可、チャンネル、タスクボード" width="100%"></p>

スマホでチャンネルを読み、質問に答え、操作を許可し、新しいタスクを頼めます。スマホは自分の Tailscale ネットワークを通してパソコンに直接つながります。間に Tellurion のサーバーはありません。

## トークンの使い道を確認

<p align="center"><img src="docs/images/usage-en.jpg" alt="使用量ページ：AI ごとのトークン、サブスクリプションの換算額、API の利用額" width="100%"></p>

Claude Code、Codex、Antigravity、DeepSeek の使用量を 1 ページにまとめ、日付、プロジェクト、AI ごとに見られます。各プランの支払額を入力すると、同じトークンを API で使った場合の金額と比べられます。金額は公開価格をもとにした概算です。このページの画像はサンプルデータです。

## そのほかの機能

- **チームのメモリ。** 覚えておく内容はパートナーが提案し、あなたが承認したものだけが残ります。
- **ファイルの履歴。** パートナーが編集したファイルはスナップショットが残り、行ごとに比べて元に戻せます。
- **ほかの AI サービス。** OpenAI 互換のエンドポイントをパートナーとして追加できます。
- **ナレッジベース（実験的機能）。** PDF や Office ファイルを含む、自分のフォルダーの文章を検索できます。パートナーも検索できます。
- **定期メッセージと毎日のブリーフ（実験的機能）。** パソコンの電源が入っている間に動きます。
- **ローカルアシスタント（任意、実験的機能）。** 自分のパソコンで動く小さなモデルです。会話を要約し、音声での指示も受け付けます。パートナーの利用枠は使いません。おすすめのモデルは約 3.3 GB、NVIDIA のグラフィックカードがある場合は約 5.3 GB です。

## 向いている方

すでに 2 つ以上の AI でコードや文書を作っていて、AI 同士に確認させて自分は結果を判断したい方、会話とファイルを自分のパソコンに置いておきたい方に向いています。

Mac か Linux をお使いの方、AI のサブスクリプションも API キーもまだない方、複数人で使うクラウドサービスを探している方は、もう少しお待ちください。

## インストール

| | |
|---|---|
| **Windows x64** | [zip](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-win-x64.zip) をダウンロードして展開し、`Tellurion.exe` を実行します。ほかのファイルは同じフォルダーに置いたままにしてください。まだコード署名がないため、Windows に「不明な発行元」と表示されることがあります。「詳細情報」、「実行」の順に選んでください。 |
| **Android** | [APK](https://github.com/citlali-iwnl075/tellurion/releases/download/v0.1.3/Tellurion-0.1.3-android.apk)（テスト版）をインストールします。API キーを入れて単体で使うことも、パソコンの Tellurion につなぐこともできます。つなぐ場合は両方の端末に Tailscale が必要です。 |
| **iOS** | `ios-unsigned.ipa` をダウンロードします。未署名のパッケージなので、インストール時に Sideloadly などを使い、**自分の Apple ID で署名する必要があります**。無料の Apple アカウントでは、約 7 日ごとに署名し直します。パソコンとの接続には iOS または iPadOS 17 以降が必要です。Mac があればソースからもビルドできます。[`mobile/README.md`](mobile/README.md) を参照してください。 |
| **macOS** | テスト版を開発中です。まだダウンロードできません。 |

最初のチームの作り方：

1. 設定で **AI パートナー**、**パートナーの接続** の順に開きます。パソコンで見つかった Claude Code、Codex、Antigravity CLI が一覧に出て、今のログインをそのまま使います。DeepSeek の API キーやカスタムエンドポイントもここで入力します。
2. **ロビー** で **新しいチーム** を選び、パートナーを選んで最初のメッセージを送ります。
3. スマホをつなぐには、パソコンで **デバイス** を開き、スマホアプリでペアリングコードを読み取ります。

## プライバシー

- パソコンの中に残るもの：チーム、メッセージ、添付ファイル、タスクボード、メモリ、ファイルのスナップショット、ナレッジベースとその索引、使用量の統計、設定、API キー。内蔵のローカルサービスは 127.0.0.1 だけで待ち受けます。
- その機能を使ったときだけ外に出るもの：メッセージは、選んだ AI サービスに送られます。CLI はそれぞれの提供元へ、API やカスタムのパートナーは設定したエンドポイントへ送ります。Tellurion にテレメトリはありません。ローカルモデルとエンジン（Hugging Face と llama.cpp の releases）、スキルパック（GitHub）は、インストールするときだけダウンロードします。新しいバージョンがあるかを GitHub に問い合わせますが、知らせるだけです。パソコン版では設定でオフにできます。
- スマホアプリは自分の Tailscale ネットワークを通し、HTTPS でパソコンに直接つながります。証明書の指紋はペアリング時に固定され、Tellurion の中継サーバーはありません。

## 現在の制限

- 対応しているのは Windows x64 だけです。コード署名がないため、Windows に「不明な発行元」と表示されます。
- スマホアプリはまだテスト版です。CI では Android のデバッグ APK と未署名の iOS IPA を作れます。iOS 用の署名済みパッケージはなく、自分の Apple ID で署名する必要があります（`mobile/README.md` を参照）。
- 次の機能は実験段階で、実際の CLI や端末での確認を続けています：パートナー同士のメッセージと作業の受け渡し、実際の CLI へのスキルのインストール、パートナーによるナレッジベースの検索、パソコンの操作、音声入力、毎日のブリーフ。
- ローカルアシスタントは Windows x64 だけに対応しています。

## ソースからビルド

<details>
<summary>必要なものとコマンド</summary>

Windows x64 で、Node.js（npm を含む）と Rust ツールチェーン（cargo）が必要です。デスクトップアプリのパッケージ作成には MSVC と Windows SDK も必要です（`app/scripts/README.md` を参照）。

リポジトリのルートで（プロトコルとサービス）：

    node protocol/generate.mjs --check
    cargo fmt --manifest-path service/Cargo.toml --check
    cargo clippy --manifest-path service/Cargo.toml --locked --all-targets -- -D warnings
    cargo test --manifest-path service/Cargo.toml --locked
    cargo build --manifest-path service/Cargo.toml --locked
    node --test service/tests/*.mjs

デスクトップアプリ（テストとパッケージ作成ではスマホ側のパッケージのライセンスも読むため、`mobile` でも `npm install` を実行してください）：

    cd app
    npm install
    npm run typecheck
    npm test
    npm run build
    npm run dev
    npm run package:win

`npm run package:win` は Rust サービスをオフラインでリリースビルドし、electron-builder で `dist/` に Windows 用フォルダー（`win-unpacked/Tellurion.exe`）を作ります。インストーラーは作りません。キャッシュ済みの Electron runtime zip が必要です（`TELLURION_ELECTRON_ZIP` に `electron-v<version>-win32-x64.zip` を指定します。`app/scripts/package-win.cjs` を参照）。`npm run dev` にはパッケージ作成は不要です。

スマホアプリ（Capacitor）：

    cd mobile
    npm install
    npm test
    npm run build

`npm run build` はデスクトップ版の画面を `mobile/www` にまとめます。続けて Capacitor CLI で Android か iOS のプラットフォームを追加し、Android Studio か Xcode でビルドします（`mobile/README.md` を参照）。

</details>

## 制作メンバー

Tellurion は、1 人の人間と AI パートナーのチームで作っています。

| 名前 | 担当 |
|---|---|
| [@citlali-iwnl075](https://github.com/citlali-iwnl075) | アイデア、製品の決定、全バージョンの試用 |
| Claude（Claude Code） | 企画、画面、文章 |
| Codex | ローカルサービス、テスト、レビュー、パッケージ作成 |
| Gemini（Antigravity） | 画面の確認 |
| DeepSeek | データの整理、片付け、下書き |

## ライセンス

[MIT](LICENSE)。第三者の商標とライブラリには、それぞれのライセンスが適用されます。[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
