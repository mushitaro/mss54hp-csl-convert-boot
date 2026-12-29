# MSS54HP CSL CONVERT /// BOOT

<!-- BEGIN:tsunagi-m — tsunagi-m の scripts/check.mjs --write が書く。手で直さない -->
## TSUNAGI///M

このリポジトリは **MSS54HP CSL CONVERT /// BOOT**。TSUNAGI///M の MIGRATION カテゴリのアプリ（ACW 群）。

- TSUNAGI///M は、ツール（七つのカテゴリのアプリ）、M の土台、土台の上の Mainstay、M の接点でできている（運営者、2026-11-12。七つ目の MANA は 2026-12-21 に足した）。**土台**は、本人・利用権・委任とエンジンの口を、全部の Mainstay に同じ口で出す。本番は `tsunagi-m.pages.dev` で本人・利用権・委任を持ち、m3 は 2026-11-28 からそのクライアント（住所 `m.tsunagi.app` はまだ向けていない）。**Mainstay** は、M の道具を自分の事業で回す会社（今は **m3** と **GREN BLUE**）。m3 に特別な入口は無い。**接点**は二つ：**Matrix** は LLM とツール、**Manifold** は車とオーナーをつなぐ。
- カテゴリごとに PUBLIC 群と ACW 群（AGENTS Co-WORKS）があり、どちらも誰でもサインインせずに使える（運営者、2026-12-02）。見える所では「ACW 版」と呼び、識別子（`preview`、`owner_preview`、`/mcp/works`）は変えない。AI を使える機能（Matrix コネクタ、SYNC、記録の送信）は、MESH で MOROMI を仕込んでサインインした人のもの（利用権 `owner_preview`）。Matrix の public はログイン不要のロジックだけで、Matrix コネクタはその人が開いている ACW 版をその人の AI と動かす。
- 書き込み・フラッシュと、新しい機器の接続の許可は、アプリの画面で人が行う。LLM のツールにしない。画面で一度許可したケーブルのつなぎ直しと切断、ACW 版どうしの切り替えは、オーナーが声で頼めばよい（運営者、2026-10-28）。
- 開発の規範は tsunagi-m リポジトリの Skill で、正本はそこだけ。最初に `tsunagi-m` を読み、その索引から場面の Skill を選ぶ。Claude ではプラグイン `tsunagi-m`、ほかのクライアントでは `../tsunagi-m/skills/<名前>/SKILL.md`（手元に無ければ GitHub の `mushitaro/tsunagi-m`、private）を読む。このリポジトリに Skill の写しを置かない。
- 仕事を終える前に、`tsunagi-m-project` の「終わった、と言える条件」を通す（コード、コメント、README、この AGENTS.md、docs、Skill、法務文書、カタログ、検査、リリース）。
- ずれの検査：`node ../tsunagi-m/scripts/check.mjs mss54hp-csl-convert-boot`
<!-- END:tsunagi-m -->

OBD 経由で MSS54HP のブートローダを書き換え、現車の VIN と AIF を保ったまま CSL 化する。
DS2 で書ける SA3 にローダを仕込み、マジック値と電源再投入で SA0 を書き換える方式。

ルーティングの無いウィザード1枚なので、この repo だけ **Vite + React**（Next ではない）。
`packages/dme-flash` にプロトコルと、CPU32 ＋ Am29F400BB のエミュレータが入っている。

## 参照するスキル

指示が無くても、手を動かす前に読む。

| 何を決めるとき | スキル |
|---|---|
| 意匠・レイアウト・ハブ・z-index・文言 | `tsunagi-m-design` |
| 技術選定・リポジトリ構成・検査列・ポート | `tsunagi-m-stack` |
| 環境・配信・命名・アイコン | `tsunagi-m-release` |
| スマホでの実装 | `tsunagi-m-mobile` |

## この repo の決まり

- **実車に送るものを増やさない。**ブートローダ書き換えは戻せない。経路を足すときは
  `packages/dme-flash` のテストとエミュレータで先に通す。
- **karter16 の MSS54 DS2 Tool から移植したコードは `packages/dme-flash/src/ported/ds2-tool/` に置く**（MIT の対象外）。
  足すときもここに入れ、その README の表に載せる。切り離せないファイルは二つ目の表に載せる。
  `npm run verify:ported`（`npm test` の中）が見る。
- **`packages/mate/` は mushitaro/mate-tsunagi の写し。ここで直さない。** 直すのは元のリポジトリで、
  `node scripts/verify-mate-sync.mjs --update <clone>` で写し直す。`npm run verify:mate`（`npm test` の中）が照合する。
  DME のこと（枠、答えの見分け方、目印）は `packages/dme-flash/src/dmePeer.ts` が外から渡し、karter16 由来の部分は Mate に入れない。
- **消去・書き込み・Finish は一度だけ送る。** 前の要求の答えがまだ来うる間は、送る前に目印の読み取りを挟む
  （`Ds2Link` の `sendOnce`）。繰り返すのは目印だけ。
- `tools/icons/make_icons.mjs` が作るのは**アプリの中のマーク**。OS に渡すランチャー
  アイコンは `M ICON` ライブラリから選ぶ（`tsunagi-m-release`）。
- 根の `tsconfig.json` はこの系で最も厳しい（`noUncheckedIndexedAccess`）。緩めない。
