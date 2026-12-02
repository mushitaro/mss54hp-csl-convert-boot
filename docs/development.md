# 手元で動かす・配信する

README の「開発」「リリース」の続き。2026-12-02 に README から移し、ACW 版（ゲートを開いた形）に合わせて直した。

## 開いたゲート

ACW 版は誰でも使えます。`wrangler.jsonc` の `vars.GATE_MODE` が `open` のときだけ開き、その行を消して配信し直すと、
前と同じに閉じます（`functions/_owner-gate/gate.ts`。tsunagi-m3 の正本のバイト単位の写し）。

| 開いているとき | サインインしていない・権利なし・m3 が答えない | サインイン済み（`owner_preview`） |
|---|---|---|
| 画面・資産・`sw.js` | 出す | 出す |
| `/api/*` | 401（`functions/_shared.ts` の `ownerAndDb`） | その持ち主の行だけ |
| `/spdaten/`・`/program/`・`/bootloader/` | 401（`functions/_middleware.ts` の `OWNER_ONLY`） | 出す |

- **送る経路は一つ。** `/api/*` を呼ぶのは `packages/web/src/ownerApi.ts` だけ。最初の画面に答えていて、
  `/_gate/status` が `active` のときだけ要求を作ります。`previewNotice.test.ts` がソースを読んで確かめます。
- **一度もサインインしていない端末**では、失敗の記録を端末にも溜めません（後から送られません）。前にサインインした端末で
  切れているあいだの記録は、同じアカウントでサインインし直したときに送ります。
- **最初の画面**（`previewNotice.ts`、`cloud.tsx` の `PreviewNotice`）は免責とお知らせ。サインインの有無にかかわらず出ます。
  お知らせの確認は `preview-notice:v2`、免責は「今後表示しない」のときだけ `disclaimer:v1` に残ります。
- **サインインが切れたとき**：前にサインインした端末では、ハブの上の行でそう言い、つながっていない間は `SIGN IN` を出します
  （`reauth.ts`）。ゲートが開いている間は、勝手にサインインの画面へは送りません。閉じたゲートのときの、自分で通り直す動きは残してあります。
- **Service Worker** は、持ち主だけのファイルが 401 でも入ります（ほかの一つでも外れれば入りません）。前の版の写しがあれば持ち越し、
  サインインすると足りない分を取ります（`pwa.ts` の `keepOwnerFiles`）。

## サインインしていないときの、プログラムの段

同梱の SP-DATEN は出ないので、手元の SP-DATEN（`7837340A.0PA` と CSL の `.0DA`）を「ファイルを選ぶ」で渡します。
コミュニティパッチも、手元の `.bin` を渡せます。どちらも同梱のものと同じコードが検証します。CSL のブートローダの参照
（`csl-sa0.bin`）が無いときは、この ECU の SA0 だけから導きます（参照との照合が無くなり、そうログに出ます）。

## ゲートと SYNC まで含めて動かす

`.dev.vars`（git には入りません）に:

```
M3_CLIENT_SECRET=<32 文字以上の任意の値>
GATE_DEV_ACCOUNT=<任意の UUID>     # m3 を通さずに、このアカウントとして入る。消すと、サインインしていない人
```

```bash
npm run db:migrate:local
M_VARIANT=preview npm run build
npx wrangler pages dev packages/web/dist --port 8789
```

`GATE_DEV_*` は localhost と 127.0.0.1 でだけ効き、それ以外のホストでは無視されます。
`M_VARIANT=preview` のビルドが、画面とホーム画面で ACW と名乗る ACW 版です。名前は表示だけの決まりで
（`packages/web/vite.config.ts` の `BUILD_LABEL` と `<meta name="app-label">`）、variant も、コードが比べる値も `preview` のままです。
`M_VARIANT=preview` を付けないビルドは本番の身元（app-variant が空）で、SYNC は一切の要求を出しません。

## 配信

`npm run deploy`（`scripts/deploy.mjs`）。プロジェクトは `wrangler.jsonc` の `name`
（`mss54hp-csl-convert-boot-preview`）で、`--branch main` に固定です。次のときは出さずに止まります。

- ゲート（`functions/_middleware.ts`）が無い、`npm run gate:verify` か `check-public-tree` が通らない
- 作業ツリーが汚れている、`main` でない、**GitHub の `origin/main` と HEAD が一致しない**
  （ACW 版として配るものは、公開されたソースから作ったものだけ）
- `origin` が `github.com/mushitaro/mss54hp-csl-convert-boot` でない、または GitHub が
  認証なしの問い合わせに「公開（`private: false`）で、この HEAD のコミットがある」と答えない。
  問い合わせができない（圏外、レート制限）ときも止まります
- preview ビルドの検査が通らない（ACW と名乗っていないとき、同梱のフォルダが `OWNER_ONLY` に無いときを含む）、
  BMW のファイル（THIRD-PARTY-NOTICES.md §2）が `dist/` に無い

`npm run deploy -- --check` は、関門とビルドだけを走らせて止まります。
初回の準備（Pages プロジェクト、Fail closed、D1 の移行、`M3_CLIENT_SECRET`）は `wrangler.jsonc` の冒頭にあります。
