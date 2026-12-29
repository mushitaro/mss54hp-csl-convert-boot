# 測定で確定した事実と、まだ書けない理由

README にあった記録を、2026-12-02 に文を変えずに移したもの（直したのは、リンクの行き先と ACW 版の名前だけ）。本文の「上の」「下の」は、書いた当時の README の中での言い方。

TSUNAGI ///M — E46 M3 の **MSS54HP DME** を、標準プログラムから **CSL 相当 (プログラム `0401`)** へ
**OBD (K+DCAN) 経由・車載ブートローダの純正フラッシュ経路だけで**変換するツール。
ベンチ/BDM ブートローダも、WinKFP も要らないことを目指す。

> **ブート置換・通常フラッシュの実機書込みはロック中です。**
> `HARDWARE_WRITE_ENABLED = false` と `FAST_ENTRY_WRITE_ENABLED = false`。実機への書込み・
> FAST ENTRY のサービス領域消去をロックしています。実機の読出しは 9600 baud、PRACTICE は利用可能です。
> 2026-10-06 の再レビューで修正した問題と、解錠前に残る未確認事項は
> [安全性レビュー](safety-review-2026-10-06.md) を参照してください。
> 追加の独立照合・全点中断・ブラウザ試験と未証明の境界は
> [PC上の検証結果](offline-verification-2026-10-06.md) に記録しています。

```bash
npm install
npm test           # 手元に BMW のファイルが無ければ、要るテストは skip
npx tsc --noEmit
npm run gen:region-table   # 実イメージから region_table を再生成
```

## 現在地

| | 状態 |
|---|---|
| **region_table の完全同定** | ✅ 実測・交差検証済み ([docs/region-map.md](region-map.md)) |
| アドレス解決の移植 (`flash_req_parse`) | ✅ `regionMap.ts` + 17 tests |
| 書込チャンク上限の確定 (122) | ✅ ロード時不変条件・発火を実証済み |
| **純正 CSL 0401 の同定と読み出し** | ✅ `7837340A.0PA` + `A7837331.0DA`、**92/92 検証** ([docs/image-layout.md](image-layout.md)) |
| **フルイメージ配置の確定** | ✅ 純正ファイルと実イメージの照合で検証 (`imageLayout.ts`) |
| **変種対象の同定 (MAP/フラップ)** | ✅ 全てパラメータ域・実読で確定 ([docs/variant-targets.md](variant-targets.md)) |
| **純正 CSL 6 ビルドの差分** | ✅ 実測 — 差分は 30/65536 バイト、機能差は 2 パラメータのみ ([docs/csl-variants.md](csl-variants.md)) |
| **パラメータの CRC 検証/再計算** | ✅ `calibrationImage.ts`、純正全件で検証 |
| プログラム域の整合検査 | ⚠️ 未同定だが **変種には不要**(下記) |
| DTC 無効化の符号化 | ❌ **未同定** — 「DTC オフ」を UI に出さない理由 |
| **書込プロセスの設計評価** | ✅ 1 ステップ推奨 ([docs/write-process.md](write-process.md)) |
| **非破壊バックアップの計画** | ✅ `backupPlan.ts` — 実イメージ相手に無ハードで全経路検証済み |
| **変種ビルダー (MAP / フラップ)** | ✅ `variant.ts` — 純正 CSL から組立・CRC 再計算・manifest |
| **プログラムの選択 (純正 / CP v1)** | ✅ `programVariant.ts` — 8 スパン署名で検証、較正 6 本すべてと組合せ可 |
| **DTC 無効化の符号化** | ✅ **確定** — CTL bit0 ([docs/dtc-control.md](dtc-control.md)) |
| 書込シーケンサ (dry-run) | ✅ `flashSequence.ts` — 計画と検証のみ。送信はしない |
| **ブートローダの素性の決着** | ✅ **純正 CSL ECU ダンプ 4 本と実測照合。CP v1 の BL は BMW 純正そのもの** ([docs/bootloader-replacement.md](bootloader-replacement.md)) |
| **CSL BL は 1 種類・実車の異常検出** | ✅ 5 系統一致。書くのは参照定数、導出は検査として継続 (`bootloaderReference.test.ts`) |
| **SA0 の CRC-16/ARC の同定** | ✅ 8 イメージ 16 面すべてで自己整合 |
| **ニブル→物理アドレスの確定** | ✅ ファームから復元、独立 3 系統で一致 |
| **フラッシュ品種の確定** | ✅ AM29F400。YulCmr の BDM ツールが autoselect で電気的に読んだ値 |
| **BL 置換の機構の確定** | ✅ 引き金はリセットハンドラ。コミット点はマジック書込 |
| DS2 フレーミング / テレグラム / seed-key | ✅ `ported/ds2-tool/ds2.ts` `telegrams.ts` `ported/ds2-tool/seedKey.ts` — BMW SGBD 実バイト列で固定 |
| **SA0/SA1/SA2 を含む全域読み出し** | ✅ `fullSpaceRead.ts` — seg `0x05`/`0x0C`、実イメージで再構成検証済み |
| staged ローダの組立と検証 | ✅ `blLoader.ts` `blReplace.ts` — 計画のみ。送信はしない |
| **書込の施錠** | ✅ `writeLock.ts` |
| **オフライン検証ハーネス** | ✅ CPU32 + Am29F400BB モデル + ミニアセンブラ。**BMW 自身のスタブで検証** |
| **プローブローダ** | ✅ `tools/loader/probe.s` — SA0 に触れず、自分のマジックを消し、置換と同じだけローダにとどまって記録を残す。どのブートローダより先に、両方の CPU で走らせる (2026-12-28) |
| **置換ローダ** | ✅ `tools/loader/replace.s` — **実車の標準 M3 ダンプ → 純正 CSL SA0 をバイト一致で達成** (エミュレータ上) |
| **較正の書き戻し (変換を途中でやめたとき)** | ✅ `calibrationRestore.ts` — 模擬 DME と、純正のブートローダを走らせたエミュレータで通過。実機未検証 (2026-12-28) |
| **DS2 トランスポート** | ✅ `transport.ts` — 一往復は `packages/mate` のリンクが運び、読み出しのみ再試行、書き込みの門 |
| **セッション層** | ✅ `session.ts` — ログイン・IDENT・encoding checksum・**2 パスのフルバックアップ** |
| **DME シミュレータ** | ✅ `mockDme.ts` — 実イメージを積み、エコー・ニブル写像・検閲窓・アクセス制御を再現 |
| UI | 未着手 |
| 実車接続と変換書込み | ユーザーによる実車接続経験あり。現行のブート置換・全変換書込みは実機未検証 |

## 測定で確定した事実

すべて CSL 0401 実イメージ (`Full 211323000401PD31_TERRA.bin`) と、実車で実証済みの
参照実装 (E46M3CSL_TuningTool) から。テストが数値を固定している。

### DME が受理するフラッシュ窓 — `region_table` @ `0x3AD6`

`flash_req_parse` (master `0x289C`) を capstone で逆アセンブルして位置と構造を確定し、
65 エントリすべてをイメージから生成した (`tools/analysis/`)。

- セグメント id は参照実装の `Ds2ProgrammingControl` と**一致**
  (`0x02` Write / `0x06` Erase / `0x0E` Recycling / `0x0F` Finish / `0x00` 読取)。
- variant 窓は**アドレス上位ニブルが窓を選ぶ**。`0x0`–`0x6` と `0x8`–`0xE` は完全なミラー = **2 CPU**。

| ニブル | 0 | 1 | **2** | 3 | 4 | **5** | 6 | 8 | 9 | **A** | B | C | **D** | E |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| サイズ | 8K | 16K | **32K** | 2K | 8K | **448K** | 8K | 8K | 16K | **32K** | 2K | 8K | **448K** | 8K |

**CSL 変換が書くのは 4 窓**: master/slave の**プログラム 448 KiB** (ニブル `0x5`/`0xD`) と
**パラメータ 32 KiB** (`0x2`/`0xA`)。種別で数えれば 3 だが、**書込単位としては 4**。

### 解釈は実車実証済みの定数で裏付けた

`0xA02000` (erase/write)、`0x424151`/`0x424152` ("BAQ"/"BAR", recycling)、
`0x200000`/`0xA00000` (パラメータ 32 KiB ペア) — **4 つすべてが我々のテーブル読みで受理される**。
推測ではない。

### ガード域は ECU 自身が封じている

`region_table` の id `0x03`/`0x0A` は `start=0x6000, end=0x2000`。`end <= start` は
`start <= addr < end` を絶対に満たさないので、**AIF ガードセクタはこの経路から到達不能**。
我々の保護域ガードは**二重化**であって唯一の砦ではない。

### 書込チャンクは 122 バイト (128 ではない)

ファームの `flash_req_parse` は `0x80`(128) で切るが、**先に効くのは DS2 側**: write count 上限 123、
かつフラッシュ書込は偶数長・偶数アドレス ⇒ **122 が最大の合法値**。読取用の定数とは
**必ず分離する** — 共有すると「読取を伸ばしたら書込が壊れる」潜在的ブリックになる。

`WRITE_CHUNK_MAX` はモジュールスコープの不変条件で守られ、**発火を実証済み**
(124 → "exceeds the DS2 write count cap of 123"、121 → "must be positive and even")。

### 純正 CSL 0401 は SP-DATEN にあり、読み出せる

`data/MSS54/7837340A.0PA` (MSS54HP / 参照 `211325000401` / stand **0401**) が CSL プログラム
512 KiB、`A7837331.0DA` が CSL パラメータ (**PD31**) 64 KiB。参照ノートの実イメージ名
`Full 211323000401**PD31**_TERRA.bin` の `PD31` はこのパラメータセットのこと。

形式は **Intel HEX + BMW 独自ディレクティブ**。**レコードタイプ `0x10` はデータ**で、各 64 KiB
ブロックの最終 16 バイトを運ぶ (終端と誤読すると 1 ファイル 128 バイトのコードが静かに落ちる)。
アドレスは既に DS2 空間 (`0x0050`–`0x0053` / `0x00D0`–`0x00D3` = ニブル `0x5`/`0xD`) なので、
フラッシャにそのまま渡せる。

**`data/MSS54` の 92 ファイル全部**が自身の `$CHECKSUMME` (CRC-16/ARC) と一致することを確認済み
(失敗ゼロ)。BMW はプログラムファイルにもパラメータペアと同じ CRC-16/ARC を使っている。

### フルイメージ配置 (検証済み)

| 種別 | CPU | DS2 | フルイメージ | 長さ |
|---|---|---|---|---|
| パラメータ | master | `0x200000` | `0x008000` | 32 KiB (CRC `0x0BFFC`) |
| プログラム | master | `0x500000` | `0x010000` | 256 KiB |
| パラメータ | slave | `0xA00000` | `0x088000` | 32 KiB (CRC `0x8BFFC`) |
| プログラム | slave | `0xD00000` | `0x090000` | 256 KiB |
| **保護域** | 両方 | — | `0x00000`/`0x80000` から 32 KiB | ブートローダ/AIF/サービス |

純正 `.0PA` は実イメージと 8 セクション中 2 つで **100.0000% 一致**、全体でも
**524,288 バイト中 487 バイト差** (0.0929%) — その 487 が既知の第三者改造。パラメータ CRC も
master/slave 両方が実イメージ上で一致。

### 参考: TERRA 改造の正体

487 バイトの内訳が読める: 空き領域へのコード注入 + 呼び先のフック (トランポリン)、master 側の
コード挿入、そして **参照番号 `2113`**`25`**`000401` → `2113`**`23`**`000401`** (ASCII `'5'`→`'3'` ×3)。
CSL のプログラムを標準 HP 系のファミリ版数として名乗らせている。詳細は
[docs/image-layout.md](image-layout.md)。

### 変種はすべてパラメータだけで作れる — だからプログラムは無改変で書ける

MAP 系の定数と DTC は**すべて master 半分**、フラップ (ASK) 系は**すべて slave 半分**にあり、
どちらも**パラメータ (64 KiB) の中**。**プログラム 512 KiB は 1 バイトも変えなくてよい。**

帰結として、プログラム側の整合フィールド — DS2 selection `0x0C` で報告される `DAT_00041be0`
(DS2 `0x531BE0`) の 16bit 値を含む — は **BMW が配布したままで構成上正しい**。
**そのアルゴリズムを同定する必要が無い。** 再計算が要るのはパラメータの CRC-16/ARC だけで、
これは既知・実装済み・純正ファイル全件で検証済み。

当初計画の「純正 SP-DATEN 橋渡し」は、**プログラムについては文字どおり成立する**。

主要アドレス (パラメータペアのオフセット、純正 CSL の実読値):
`k_rf_cfg` @`0xE5E4` = **`0x12`** / `k_p_saug_diag_min|max` @`0xD2F2`,`0xD2F4` /
`kf_rf_soll_ask` Z @`0xDB8A` (480 セル) / フラップ 3 DTC @`0x6164`,`0x62DE`,`0x62EC` /
`DTC_DF_MAP_PRESSURE` @`0xF420`。詳細は [docs/variant-targets.md](variant-targets.md)。

### 訂正: 純正 CSL はフラップ加算を有効で出荷している

計画では「Karter16 の 0401 イメージは ASK 全ゼロ・フラップ診断削除済み」としていたが、**実測は逆**。
純正 PD31 も参照実イメージも `kf_rf_soll_ask` の 480 セル中 **188 セルが非ゼロ**で、負荷とともに
増加し全開で本表の約 4 %。TUNER ドキュメントのその記述は**別のイメージ**を指していた。
実 CSL にはスノーケルフラップがあるので、有効なのが自然。

### DTC の有効/無効は CTL バイトの bit0

`ed_report` (master `0x033636`) の冒頭が `if ((k_ed_fil_base[err].K_ED_FIL_CTL & 1) == 0) return 0;`。
**bit0 が 0 なら故障は数えられず記憶されない。** 純正 CSL PD31 の 241 レコード中 **94 件が既に
bit0 クリア**で、BMW 自身がこの仕組みで DTC を無効化している。

アドレスは **CSL 0401 でのみ有効**であることを実測で確認した (CSL 6 本は 241/241 のレコード署名が
一致、標準パラメータは master 側の表が別の場所)。ビルダーは書く前に署名を検証し、CSL 0401 でなければ
**拒否する**。

### ⚠ MAP の DTC を消すとフォールバックまで消える

`ed_report` の**戻り値**が MAP の健全性フラグ `p_saug_st` になり、`rf_diag` はそれを見て
Alpha-N フォールバックを選ぶ。DTC を無効化すると戻り値が 0 になり、**DME は MAP を「正常」と
判断してフォールバックを選ばない**。

さらに `rf_diag_lut` (master `0x3D534`) を実読すると `rf_diag_ed_st` は **0/1/2 の 3 値**を取り、
**`ed_st=2` では `k_rf_cfg` に関係なく `RF = rf_p_saug`(MAP 直値)** になる。MAP DTC を無効化すると
インデックスの MAP ビットが落ちないので、**LLS 故障が 1 つ起きただけでこの経路に入る**。

⇒ **MAP の DTC は無効化しない。** 記憶される DTC こそが、全ての故障の組合せで Alpha-N を保証する
入力である。MAP の選択肢は **使う** (`0x12`) と **使わない/後で使う** (`0x02`、**DTC は有効のまま**)
の 2 つで、後者 2 つは同一イメージ。無効化するのは**フラップ 3 件だけ**。

### ⚠ フラップ EGAS 表を 0 で埋めてはいけない

`kf_egas_wdk_ask` は加算ではなく**フラップ開時に選ばれるスロットル開度マップ**。通常表とは
322 セル中 4 セル・x 軸 1 点しか違わず、値は最大 1000。**0 で埋めると、フラップ開と判定された
瞬間にスロットル 0 が指令される**(ポット未装着＋DTC 無効なら実際に起こり得る)。
正しい処理は**通常表の軸と z を ask 表にコピー**すること。`kf_rf_soll_ask` は加算なので 0 が正しい。

### 訂正: `checksum_b`/`checksum_s` はフラッシュ署名ではない

当初の計画は両者を `FLASH_SIGNATUR_PRUEFEN` の実体としていたが**誤り**だった。

- `checksum_b` の唯一の呼び出し元は `ed_fil_table_restore_from_flash` で、
  **エラーフィルタ表 (0x54C B) の 1 バイト整合検査**。
- `checksum_s` は逆コンパイル済み 644 関数中に**呼び出し元が無い**。
- signature/CRC を名乗る関数は逆コンパイル済み範囲に**存在しない** (1,705 関数中 644 のみ)。

**既知で実証済みの整合検査はデータペアの CRC-16/ARC だけ** (slave `0x3FFC` / master `0xBFFC`)。

### ブートローダのアプリ引き渡しに画像検証は無い

`boot_handoff_dispatch` (master `0x30BE`) のゲートは **`aif_tail_guard_key == 0x66` の 1 バイト**だけで、
一致すれば `(*DAT_00004884)()` へ跳ぶ。チェックサム照合は無い。**改変プログラムを止める署名は
(この経路には) 無い**一方、**不完全な画像でも跳んでしまう**ということでもある。

### master が Finish を受けるかは、較正の中身で決まる (2026-12-28)

Finish は、書込みセッションを終えて DME を通常のモードに戻すテレグラムである。純正の master の
ブートローダ (`0x22C0`) は、較正の書込みセッションの Finish を次の検査で決める。較正のオフセット
`0x3FB0` にあるロングが指す先に、同じ内容の参照が 3 つ並んでいて、それがプログラム側の参照と合うこと
(`0x2CDC`、`0x2B9E`、`0x2C2C`)。較正のほかのバイトは読まない。

純正のブートローダをエミュレータで走らせた結果
(`packages/dme-flash/src/emulator/calibrationRestore.test.ts`):

| master の較正 | Finish の応答 | そのあとのモード | フラッシュ回数の記録 |
|---|---|---|---|
| ローダの残り、または消去したまま | `A0 0F 00 00 00 00 0F` (15) | 較正の書込みモードのまま | 使わない |
| 別のプログラムの較正 (標準 M3 のプログラムに CSL の較正) | 末尾 `0E` (14) | 較正の書込みモードのまま | 使わない |
| 元の較正 | 末尾 `01` (完了) | 通常 | 1 語使う |
| 元の較正と 1 バイトだけ違うもの | 末尾 `01` (完了。気付かない) | 通常 | 1 語使う |

- slave は、較正の中身にかかわらずセッションを閉じる。決めるのは master である。
- **ローダの動作確認かブートローダの置換を一度始めた DME は、較正を書き戻すか、変換を最後まで通すまで、
  通常のモードに戻れない。** どちらの工程も、始めに較正を消去するからである。
- **Finish は、書いたバイトの検査ではない。** 1 バイト違う較正にも「完了」と答えた。較正の書き戻しが
  Finish の前に 2 回読み戻して照合するのは、このためである。
- 通常のモードから較正を書くと、記録を 2 語使う (書込みモードに入るときと、出るとき)。
  ローダの工程のあとは、すでに書込みモードなので 1 語である。
- READ (`0x1F44`) は、書込みセッションの状態 (`0xFFD00E`) を見ない。ブートローダの中でこの番地を
  参照するのは、初期化、ProgramControl、フラッシュ回数の記録の書込みだけで、READ と、その番地の解決
  (`0x289C`)、コピーのルーチン (`0x31B6`) には無い。書込みモードの間に読み戻せる根拠である。

走らせたのは master と slave それぞれのブートローダのコードで、2 つの CPU の間の転送と UART は
走らせていない。実機でも測っていない。

---

## まだ書けない理由

パラメータと変種については、**組み立てたバイト列を送るトランスポート層がまだ無い**。
そしてブートローダ置換については、危険の所在が当初の想定とまったく違う場所にあった。

### ブートローダ置換 — 何が分かり、何が残っているか

詳細は [docs/bootloader-replacement.md](bootloader-replacement.md)。要点だけ:

- **素性は決着した。** 純正 CSL ECU ダンプ 4 本 (BMW 出荷、2004-12-21) の SA0 は
  CP v1 と 1 バイトも違わない。「標準 M3 に 6/3 バイト当てて CRC 再計算したもの」＝純正である
  ことが実測で証明された。
- **消去単位も確定した。** Am29F400BB のセクタ境界と region_table の窓が完全に一致し、
  ニブル→物理アドレスの対応をファーム自身から復元できた。
  副産物として、**プログラム窓 (448 KiB) の消去はファーム側で明示的に許可されている**ことも分かった。
- **⚠ 引き金は cmd `0x34` ではなくリセットハンドラだった。**
  フラッシュ `0xFFFC` にマジックを書いた瞬間から、DME は電源投入のたびに `0x8000` へ飛ぶ。
  ローダが失敗すれば、**SA0 を 1 バイトも消していなくても** OBD からは二度と応答が返らない。
  ⇒ ローダの**最初の**フラッシュ操作をマジックの消去にすることで、
  最も起こりやすい失敗群を「ブリック」から「一度リセットすれば元通り」に変える設計にした。
- **⚠ ブートローダへの無消去書込は、ファームが受理してしまう。**
  消去は拒否されるが、Finish 後の状態ではニブル `0x1`/`0x9` への seg `0x02` が通る。
  NOR はビットを 0 にしかできず SA0 は消去できないので、**誤って書いたら BDM 以外に戻す道が無い**。
  `telegrams.ts` が両経路で無条件に拒否する。

**ローダとその検証は実装済み** ([docs/bootloader-replacement.md](bootloader-replacement.md) §9-10)。
エミュレータ上で、実車の標準 M3 ダンプから出発して純正 CSL の SA0 にバイト一致で到達し、
loaderが変更するのはSA0、magic、およびmasterのモード遷移用AIF counter 2ワード。
VIN・AIF履歴領域は書き換えない。純正消去/Finishもcounterを更新するため、
「サービス領域は全く変わらない」という旧説明は撤回した。検証範囲は
[PC上の検証結果](offline-verification-2026-10-06.md) を参照。

**トランスポート層も実装済み。** シミュレータ相手に、ログインからフルバックアップまで
実際に走る経路として通っている (`session.test.ts`)。

⇒ **M1 (無リスクのフルバックアップ) は実車に向けられる状態**にある。
現行のどのツールも取れない SA0/SA1/SA2 込みの 1 MiB を、2 パスで読んで照合する。
純正 CSL DME を持つ人がこれを走らせれば、コミュニティは無リスクで
権威ある SA0 を公開できる。

UIを含むPC上の検証を実施済み。ユーザーによる実車接続経験はあるが、
現行のブート置換・全変換書込みは実機未検証で、書込は施錠されたまま。
今回は予備DMEなし・PCのみというユーザー指定で検証した。PC上の成功は実機の安全保証ではない。
**最初に arm するのはプローブローダ**であって置換ローダではない。

### 次の一歩は非破壊の読み出し

`fullSpaceRead.ts` が seg `0x05`/`0x0C` で **SA0/SA1/SA2 を含む全 512 KiB** を読む。
現行のどのツールも取れないフルバックアップであり、同時に
アドレス方式のベンチ実機検証と、ニブル→物理の実測確認を兼ねる。
**危険な操作の前に、危険でない操作で同じ仮説を試せる。**

## 構成

```
packages/dme-flash/src/
  regionTable.generated.ts   実イメージから生成 (手で編集しない)
  regionMap.ts               flash_req_parse の移植: 受理判定・拒否理由・窓の列挙
  paband.ts                  BMW Austausch-Datei (.0PA/.0DA) パーサ + CRC-16/ARC
  imageLayout.ts             DS2 アドレス <-> フルイメージ、保護域、ロード時不変条件
  calibrationImage.ts        64 KiB パラメータペアの組立・CRC 検証・再計算
  backupPlan.ts              非破壊読み出しの計画と再組立 (読取セグメント以外を送れない)
  variant.ts                 MAP/フラップ変種の組立・DTC 制御・manifest
  programVariant.ts          書き込むプログラムの選択。コミュニティパッチ v1 を純正 .0PA と照合して検証
  flashSequence.ts           書込シーケンスの計画と検証 (dry-run。送信はしない)
  --- ブートローダ置換 (M0) ---
  writeLock.ts               HARDWARE_WRITE_ENABLED=false — 破壊的テレグラムを例外で止める唯一の門
  telegrams.ts               各コマンドのバイト列 + ニブル二重ガード (消去/書込で別リスト)
  ported/ds2-tool/           karter16 の MSS54 DS2 Tool から移植した部分 (MIT の対象外。README.md を読む)
    ds2.ts                   DS2 フレーミング [0x12][len][data][xor]
    seedKey.ts               cmd 0x90 の seed/key (cmd 0x91 はボーレートであってログインではない)
    programming.ts           セグメントの名前・書込応答の照合・ENCODING CHECKSUM
    serviceBlock.ts          Free Identifiers セクタの配置
    calibrationChecksum.ts   パラメータの CRC の場所と範囲
  echoMismatch.ts            エコー不一致の切り分け
  fullSpaceRead.ts           seg 0x05/0x0C で SA0/SA1/SA2 を含む全 512 KiB を読む
  bootloaderImage.ts         SA0 抽出・CRC-16/ARC・M3<->CSL パッチ・純正ダンプとの照合
  blLoader.ts                staged パラメータセクタの組立 (マジックは必ず最後尾)
  blReplace.ts               置換シーケンスの計画と検証
  emulator/
    flashAm29f400.ts         Am29F400BB 状態機械 (ビットは 0 にしか書けない / 動作中は読めない)
    cpu32.ts                 CPU32 インタプリタ (未実装オペコードは例外)
    machine.ts               メモリマップ・SIM・チップセレクト・ウォッチドッグ
    asm68k.ts                CPU32 ミニアセンブラ
    bmwStubs.test.ts         BMW 自身の消去/書込スタブでエミュレータを検証
    asm68k.test.ts           BMW の実バイト列でアセンブラを検証
    probeLoader.test.ts      プローブローダの完走と、注入した危険での失敗
    replaceLoader.test.ts    標準 M3 → 純正 CSL の置換を端から端まで
  index.ts                   パッケージ入口 (層構成のドキュメントを兼ねる)
  transport.ts               DS2 リンク: タイムアウト・再試行・書込ロックの第 2 の門 (一往復は packages/mate)
  dmePeer.ts                 DME のことを Mate に渡す所: 枠・答えの見分け方・目印の読み取り
  session.ts                 読み出し専用セッション。2 パスのフルバックアップ
  mockDme.ts                 DME シミュレータ (書込は実装しない — 未検証を検証済みに見せないため)
  fastEntry.ts               FAST ENTRY の保全計画・拒否条件・見積り (docs/fast-entry.md)
  practiceEcu.ts             PRACTICE の合成 ECU・トランスポート・ペース制御
  dmeCable.ts                ケーブル (Mate の WebUSB。Android。ボーレートを開いたまま変更できる)
  *.test.ts                  360 tests — 実ファイル/実イメージ/BMW SGBD の実バイト列で固定
packages/mate/               TSUNAGI///Mate の写し: ケーブルと、一往復ずつ運ぶリンク。ここで直さない
packages/web/                Android 専用 (WebUSB) のフラッシュ UI。TSUNAGI ///M デザイン言語
  App.tsx                    7 ステップの導線。ハブ 1 個・書込経路 1 本
  steps.tsx                  各ステップの問いと選択肢
  components.tsx             ///M の部品 (LED・ハブ・選択行・予約スロット)
  copy.ts                    全文言 (ja/en を型で相互検査。安全に関わる文は片方の言語だけ)
  usb.ts                     navigator.usb に触れる唯一のファイル
  pwa.ts                     Service Worker の登録とビルド ID
  sw-template.js             Service Worker 本体 (ビルド時に資産名を焼き込む)
data/genuine-csl/            純正 CSL ECU ダンプ (素性照合用。YulCmr 由来)
tools/loader/
  probe.s                    プローブローダ (672 B) — SA0 に触れず自分のマジックを消し、滞在を記録
  replace.s                  置換ローダ — 全16 KiB CRCを検査してSA0を置換
tools/analysis/
  find_region_table.py       flash_req_parse の逆アセンブル (テーブル位置の同定)
  dump_region_table.py       全 65 エントリのダンプ
  region_map.py              セグメント×ニブル表 + 交差検証
  gen_region_table.py        -> regionTable.generated.ts
  parse_pa.py                .0PA/.0DA の解析 (探索用)
docs/region-map.md           region_table の根拠と全データ
docs/image-layout.md         SP-DATEN 形式・配置・TERRA 差分の根拠
docs/variant-targets.md      MAP/フラップ変種のアドレスと純正値、DTC の未確定点
docs/csl-variants.md         純正 CSL 6 ビルドの差分。機能差は MIL 制御と Vmax リミッタの 2 つだけ
docs/write-process.md        書込シーケンス・所要時間・フラッシュカウンタ・1 vs 2 ステップ評価
docs/dtc-control.md          DTC の有効/無効 (CTL bit0)、MAP フォールバックの安全上の含意
docs/bootloader-replacement.md  BL 置換の機構・素性の決着・危険の所在 (最重要)
docs/fast-entry.md           125000 baud への入口と代償。TUNER 高速化実装の取り込み結果
docs/bdm-tool.md             自作 BDM ツールの設計。既存のフラッシュ資産をそのまま乗せる筋道 (未実装)
```

## 出典 / 流用

- **CSL 0401 逆アセンブル**: `CSL_0401_Binary_Disassembly_Notes` (karter16)。CPU32/68k・ビッグエンディアン。
- **実車実証済みの DS2 フラッシュ実装**: `E46M3CSL_TuningTool` (TUNER)。パラメータ域の erase/write/verify、
  fast entry、transport、データ CRC。本ツールはここへモジュールとして戻せる形を保つ。
- **BMW 純正フラッシュ手順の参照**: `E46M3SMG2_TuningTool/E46_v74` (SP-DATEN E46 v74) の
  `ecu/10FLASH.prg` と `data/MSS54/*.0PA|.0DA`。
- 設計は skill `tsunagi-m-design`、破壊的経路の規律は同 `references/link-measurement-and-safety.md`。
