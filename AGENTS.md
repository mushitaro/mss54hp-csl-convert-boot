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
- **`packages/mate`（ケーブルと、一往復ずつ運ぶリンク）と `packages/ds2-next`（DME の電文）は写し。**ここで編集しない。向こうを直して
  `node scripts/vendor.mjs --update <mate|ds2-next> <clone>`（照合は `npm test` の中）。この道具だけのケーブルの決まり（使う速度は
  9600・38400・125000 だけ、線の異常は届いたバイトより先に言う、`drain` と `recoverRead` は別）は
  `packages/dme-flash/src/webUsbFtdiTransport.ts` にある。
- **読むだけの作業は `ReadSession`、書く工程は `Ds2Session`。**何を読むかは `dmeReads.ts` の一か所。`ReadSession` の門は読む四つの命令だけを
  通すので、ほかの命令を足さない。前の電文（`ds2.ts` ほか）を使うファイルを増やさない（`npm run ported:verify`）。残りの一覧、
  新旧の比較、実車で確かめることは `docs/link.md`。
- `tools/icons/make_icons.mjs` が作るのは**アプリの中のマーク**。OS に渡すランチャー
  アイコンは `M ICON` ライブラリから選ぶ（`tsunagi-m-release`）。
- 根の `tsconfig.json` はこの系で最も厳しい（`noUncheckedIndexedAccess`）。緩めない。
