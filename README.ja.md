# MSS54HP CSL CONVERT /// BOOT

<!-- BEGIN:readme-switch — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
[English](README.md) | 日本語
<!-- END:readme-switch -->

<!-- readme: reviewed 0.1.0, english 3e077ed61276 -->

BMW E46 M3 の DME（MSS54HP）を OBD から丸ごと読み出してバックアップします。標準の DME を、ベンチの書き込み器を使わず OBD だけで CSL 相当（プログラム `0401`）に変換することを目指しています。この版では、実機への書き込みは施錠しています。TSUNAGI///M の MIGRATION のツールです。

## 使う

<!-- BEGIN:readme-open — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
- ACW 版（AGENTS Co-WORKS）：<https://mss54hp-csl-convert-boot-preview.pages.dev/>
- 誰でも、無償で、サインインせずに使えます。
<!-- END:readme-open -->

- 動くところ：Android（Chrome。WebUSB）。PC と iOS で動くのは PRACTICE だけです。Windows でケーブルを開くと、INPA・Tool32・ISTA から取り上げることになります。
- 要るもの：FTDI チップの K+DCAN ケーブルと、13.5 V の安定化電源。イグニッション ON、エンジン停止。
- サインインしていないとき：アカウントへの保存のほかは、全部使えます。同梱のファイル（BMW の SP-DATEN、CSL のブートローダ、コミュニティパッチ）は、サインインすると付いてきます。無いときは、お手元のものを選びます。
- 車が無くても、PRACTICE で、模擬の DME を相手に全部の手順を試せます。

## AI と一緒に

<!-- BEGIN:readme-ai — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
- **無料の MCP サーバー（MIGRATION）**：渡したファイルを AI が読み、計算します。自分の PC で動き、サインインは要りません：`npx -y matrix-tsunagi mcp migration`
- MOROMI について：[MESH](https://m3.tsunagi.app/mesh)
<!-- END:readme-ai -->

- 無料のサーバーは、渡した DME のバックアップを読み、二つを比べます。VIN と識別の記録は出さず、何も書き換えません。中身はこのリポジトリのコードです。

## できること

どなたでも、サインインせずに：

- **DME を確かめる（IDENT）。** プログラム番号、二つの CPU がどのブートローダを載せているかとその CRC、DME 自身の自己検査。
- **1 MiB を丸ごとバックアップする（BACKUP）。** 両方の CPU の全域で、配布されているどのファイルにも無いブートセクタとサービスブロック（VIN、AIF、フラッシュ回数）を含みます。2 回読んで照合し、実車で約 27 分。ファームウェアが読ませない 24 バイトだけは入りません。
- **保存したバックアップを車と照合する。** 全域を 1 回読んで比べ、約 14 分。この DME のものか、その後どのセクタが書き換えられたかを言います。
- **作業の全体を見る（PLAN）。** 二つの CPU それぞれでのローダの動作確認、二つのブートローダ、プログラムとパラメータ。次の工程は DME から読み取ります。
- **何を書くことになるかを選ぶ。** BMW が出した 6 つの CSL の版、純正のプログラムかコミュニティパッチ（先に純正のファイルと突き合わせて検証します）、車の装備（MAP センサ、スノーケルフラップ、カムシャフト）。
- **PRACTICE で、その全部を最後まで動かす。** イグニッションの入れ直しも含みます。変換を途中でやめるときに、パラメータ域（較正）を最初のバックアップの内容へ書き戻す工程（RESTORE）も、PRACTICE で試せます。
- **バックアップとログをファイルに保存する。**

MOROMI を仕込んだ方は、サインインすると、加えて：

- **UPLOAD** で、セッション（バックアップとログ）を自分のアカウントに保存し、別の端末で取り出す（SYNC）。失敗のたびに記録を送り、不具合を調べられます。
- 同梱のファイルを、電波の無いガレージのために端末に持つ。

## 安全

- 車に書くもの：ありません。`HARDWARE_WRITE_ENABLED` と `FAST_ENTRY_WRITE_ENABLED` は、どちらも `false` です（`packages/dme-flash/src/writeLock.ts`）。消去と書き込みは、誰がサインインしていても、送る前に全部断ります。設定では変えられません。
- 戻せないもの：この版にはありません。目指している変換では、ローダのマジックを書いた時が後戻りできない所です。ローダが動いてもフラッシュに書けなかった場合は、ローダが DME 自身のブートローダに処理を渡し、アプリがマジックを消します。ローダがまったく動かない場合と、ブートローダの書き換え中に電源が切れた場合は、戻す手段は BDM だけです。
- 途中でやめたとき：ローダの動作確認とブートローダの置換は、どちらも始めにパラメータ域（較正）を消去します。変換を途中でやめると、パラメータ域は空か、ローダの残りです。アプリには、最初のバックアップのパラメータ域を書き戻す工程（RESTORE）があります。消去の前に、バックアップがこの DME のものであること、プログラムが同じであること、フラッシュ回数の記録に残りがあることを確かめ、どれか一つでも合わなければ何も消去しません。MASTER のブートローダを置換したあとは書き戻せず、進む道はプログラムの書き込みだけです。この工程も、実車では確かめていません。
- 実車で確かめていないもの：ブートローダの置換と、変換の全体。何を確かめ、何を確かめていないか：[安全性レビュー 2026-12-28](docs/safety-review-2026-12-28.md)、その前の[安全性レビュー](docs/safety-review-2026-10-06.md)と[PC上の検証結果](docs/offline-verification-2026-10-06.md)。
- 最初に取ったバックアップを、必ず保管してください。すべて自己責任でお使いください。アプリは、サインインの有無にかかわらず、開く前にこの同意をお願いします。
- PRACTICE が模擬するのは DME で、コードではありません。同じセッション、フレーム、拒否が動きます。できたファイルの名前は `PRACTICE_NOT-A-CAR_…` です。
- 新しい機器の許可は、人が画面で行います。AI は行いません。

## 仕組み

- `packages/dme-flash`：DS2 のリンク、region table、バックアップ、書き込む内容の組み立て、ブートローダの置換、較正の書き戻し、書き込みのロック、そして BMW 自身のスタブが走る CPU32 ＋ Am29F400BB のエミュレータ。
- `packages/mate`：TSUNAGI///Mate の写し。TSUNAGI のアプリに共通のケーブルとリンク。ここでは直しません。
- `packages/web`：ウィザード一枚（Vite + React）。`App.tsx` はハブを状態から導き、書き込みの経路は一つ。文言は二言語とも `copy.ts`、家族共通の文は `acwCopy.ts`。
- `packages/web/src/ownerApi.ts`：API への唯一の経路。`functions/`：ゲート（tsunagi-m3 の正本のバイト単位の写し）、持ち主にだけ出すファイル、API。問い合わせは全部、持ち主で絞ります。
- `tools/loader`：プローブと置換のローダ（アセンブリ）。`tools/analysis`：逆アセンブルと独立の検査。

長い話：[測定で確定した事実と、まだ書けない理由](docs/measured-facts.md)、[アプリの記録：画面、リンク、間違いと直し方](docs/app-notes.md)、[ブートローダの置換](docs/bootloader-replacement.md)、[region map](docs/region-map.md)、[配置](docs/image-layout.md)、[CSL の 6 つの版](docs/csl-variants.md)、[MAP とフラップ](docs/variant-targets.md)、[DTC](docs/dtc-control.md)、[書き込みの手順](docs/write-process.md)、[FAST ENTRY](docs/fast-entry.md)、[BDM の道具](docs/bdm-tool.md)。

## 開発

```bash
npm install
npm run hooks:install      # 最初に一度：コミット前に check-public-tree
npm run dev                # 画面だけ。ゲートと API は無い
npm test
npm run typecheck          # アプリ、道具、functions/
npm run lint
npm run test:ui            # ビルドしたアプリを、模擬の DME につないでボタンで通す
npm run gate:verify        # ゲートが正本と同じか
npm run check:public       # 入れてはいけないものが git に無いか
npm run build              # ACW 版は M_VARIANT=preview を付ける
npm run gen:region-table   # プログラムのファイルから region table を作り直す
```

ゲート・API・D1 込みで動かすこと、サインインしていないときに変わること：[docs/development.md](docs/development.md)。

このリポジトリに無いもの：BMW の SP-DATEN、CSL のブートローダ、Community Patch のプログラム、実車の DME から読んだもの（[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) の §2）。要るテストは skip します。skip は合格ではありません。

## リリース

<!-- BEGIN:readme-release — tsunagi-m scripts/readme.mjs --write; do not edit by hand -->
| 環境 | 住所 | 中身 |
|---|---|---|
| ACW | <https://mss54hp-csl-convert-boot-preview.pages.dev/> | 開発ブランチ |

リリースは、TSUNAGI///M の `tsunagi-m-release` に従います。
<!-- END:readme-release -->

配信は `npm run deploy` だけです。ゲート、公開ツリー、作業ツリー、`origin/main`、ビルドのどれかが違えば断ります（`scripts/deploy.mjs`）。

## プライバシー

サインインしていなければ、ACW 版は何も送りません。読み出したものと保存したものは、端末の中だけにあります。通信は、アプリの取得、新しい版の確認、サインインしているかどうかの確認だけです。画面の二つの書体は Google Fonts から読み込みます。サインインしていれば、UPLOAD でバックアップ（VIN、AIF、フラッシュ回数を含む）とログを送り、失敗の記録は自動で送ります。どちらもアプリの中で削除できます。何を、いつ、なぜ送るかは最初の画面が言い、答えるまで何も送りません。端末だけで動くビルドは、何も送りません。[プライバシーポリシー](https://m3.tsunagi.app/privacy-policy#preview)

端末に保存するもの：アプリそのものと、最初の画面への答え。サインインしたことのある端末では、同梱のファイルと、送信待ちの記録も。バックアップは、保存したファイルとしてだけ残ります。

## ライセンスとクレジット

MIT（[LICENSE](LICENSE)）。ただし **karter16** の [MSS54 DS2 Tool](https://github.com/karter16/MSS54-DS2-Tool-Public) から移植したコードは対象外です。[一つのフォルダ](packages/dme-flash/src/ported/ds2-tool/README.md)に名前を付けて置いてあり、自分のプロジェクトで使いたい方は karter16 に確認してください。SP-DATEN のファイルと CSL のブートローダは BMW のもの、Community Patch はその作者のものです。どれもこのリポジトリには無く、ACW 版はサインインした持ち主にだけ配ります（[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）。CPU32 の解析は **karter16** の CSL 0401 逆アセンブルノートと照らして確かめ、DS2 のフラッシュの実装は [MSS54HP CSL CONVERT /// TUNER](https://github.com/mushitaro/mss54hp-csl-convert-tuner) に学びました。土台になった仕事は、アプリの CREDITS に記しています。
