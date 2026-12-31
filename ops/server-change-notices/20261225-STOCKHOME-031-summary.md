# Server Change Notice

record_type: server_change

template_type: full

policy_bundle_version: 2026-09-05.1

notice_id: 20261225-STOCKHOME-031

app: stockhome

source_branch: main

source_commit: 00e3cb3e377fb020a48a66fd299f503260b82114

production_baseline_commit: 852f5ef60f6c81d80a501eb384e57a565621bd54

release_commits: 852f5ef60f6c81d80a501eb384e57a565621bd54..00e3cb3e377fb020a48a66fd299f503260b82114

impact_level: L3

status: ready_for_review

created_by: Claude

production_change: required

vps_management_handoff: required

deployment_status: applied

## 変更概要

過去の日付の購入を登録したときの在庫計算を直す（`f338c1d`、差し戻し対応 `160f3a9`・`00e3cb3`）。

1. **加算する量**: 在庫が切れていた期間のある品目や、初めて購入を登録する品目では、購入が在庫に加わった日から今日までに消費したはずの分を除いて足す。
   在庫が切れていなければ、従来どおり全量を足す。手動登録・取込候補の確定・夜間バッチの反映で共通
2. **たどり直しによる計算**: 品目ごとに「残数が確かな最後の時点」（基準: `item_runtime_states.stock_anchor_qty`・`stock_anchor_at`）と、購入ごとに在庫へ加えた日時（`purchase_logs.stock_counted_at`）を残す。
   登録・数量の訂正・購入の取り消し・候補確定の取り消しのたびに、基準から購入を日付順にたどり直して残数を求める。先の購入を取り消したとき、後の購入が消費を引き受け直す分も反映される
3. 在庫計算の起点を選ぶ処理を関数に切り出した（計算結果は変えない）

同じcommitに mobile の修正（品目編集画面を最新の値で開く）を含むが、APIのartifactには影響しない。client配信は別承認。

## 変更理由

app owner 依頼のアプリ全体調査（2026-12-25）で見つかった不具合。従来は、在庫0の品目に過去の購入を登録すると、消費済みのはずの分も含めて全量が今日の在庫に加わり、残数が多めに出ていた。
app owner が修正と本通知書の作成を了承（2026-12-25）。

## server_impact判定

server_impact: approval_required

判定理由: 本番APIのコード変更と migration（列追加）があり、image再build・再起動と migration 適用が必要。

impact_level の判断: **L3**。永続データ（在庫の補正値）の計算を変えるため。

## 現在と変更後

例は「1単位を10日で消費する品目」。

| 項目 | 現在（`852f5ef`） | 変更後（`00e3cb3`） |
|---|---|---|
| 在庫0の品目に、5日前の購入1個を登録 | 残数 1 | 残数 0.5 |
| 在庫0の品目に、20日前の購入1個を登録 | 残数 1 | 残数 0 |
| 在庫が切れていない品目に、過去の購入を登録 | 全量を加算 | 同じ |
| 今日の日付の購入 | 全量を加算 | 同じ |
| 最後に数えた日（在庫補正）より前の購入を後から登録 | 全量を加算 | 同じ |
| 10日前と5日前の購入を1個ずつ登録し、10日前を取り消す | 残数 2 → 1 | 残数 1 → 0.5 |
| 購入の取り消し・数量の訂正 | 数量の差をそのまま増減 | 基準からたどり直した残数にする |
| 反映前に登録済みの購入の取り消し・訂正 | 数量の差をそのまま今日の残数から増減 | 基準の時点の残数を数量の差だけ直し、そこからたどり直す |
| 数えなおした日より前の購入の取り消し・訂正 | 数えなおした直後は変わらないが、その後に購入を登録していると数量の差だけ増減する | 残数は変わらない |

## 影響対象

- service/container: `stockhome-api-prod`（image再build・再作成）。`stockhome-postgres-prod` は migration のみ
- URL/port/bind/domain/TLS/health/認証不要endpoint: 変更なし
- cron/timer/worker: 夜間バッチの時刻・手順・ログeventは変更なし。反映予定日を過ぎてから反映される購入の加算量だけが変わる
- dependency: なし（`852f5ef..00e3cb3` で `package.json`・`package-lock.json`・Dockerfile・compose に差分なし）
- data/DB/volume: `purchase_logs` に1列、`item_runtime_states` に2列（いずれも nullable）を追加
- API応答: 項目の追加・削除なし（追加した列は返さない）
- log/monitoring: 変更なし
- GAS（bridge）: 変更なし

## production変更

- 必要性: あり
- 想定作業: 通常のAPI deploy（`npm run deploy -- -Commit 00e3cb3e377fb020a48a66fd299f503260b82114`）。起動時の `prisma migrate deploy` で migration が適用される
- 適用されるmigration: `20261225190000_add_stock_replay_anchor`（1件）。1回目の提出にあった `20261225180000_add_purchase_applied_stock_qty` は、本番未適用のため削除して置き換えた
- downtime: 既存と同じ（brief-restart）
- maintenance window: 不要。夜間バッチ（19:55 JST）とGASの配信（20時台）の時間帯は避けたい

## 利用者への影響

- user_maintenance_impact: possible
- 対象利用者・機能: 単一世帯。反映時の短い再起動の間、アプリの読み込み・保存と Muse からの問い合わせが一時的に失敗する可能性がある（再試行で回復）
- 反映後: 反映だけでは現在の残数・予測は変わらない。以後に過去の日付で登録・確定した購入で、残数が従来より少なく出ることがあり、その分「切れそう」の通知が早く出ることがある
- 通知方法: 不要（app owner へ説明済み）

## env・secret contract

- 変更: なし
- provisioning/rotation: 不要

secret値は記載していない。検証では使い捨ての値のみを使用した。

## Data・migration・backup

- schema/format変更: `purchase_logs.stock_counted_at`（TIMESTAMP(3)）、`item_runtime_states.stock_anchor_at`（TIMESTAMP(3)）・`stock_anchor_qty`（DOUBLE PRECISION）の追加。いずれも nullable、既定値なし
- 既存データの書き換え: なし。既存の行は null のまま。反映後に初めて購入を登録・訂正・取り消しするとき、その時点の補正値を基準として保存し、それまでの購入は基準に含まれるものとして扱う
- 過去に多めに加算された在庫の補正: 行わない（利用者が「在庫のなおし」で直せる）
- transaction・同時実行: たどり直し・補正値と基準の更新・購入行の作成（または更新・削除）は、従来と同じく品目行ロックを取った1つの transaction で行う。ロック順は変更なし
- 途中失敗: migration が失敗した場合はAPIが起動しないため、deploy手順の失敗として扱う
- backup: deploy前の既存のDB backup手順に従う
- backward compatibility: 旧コードは新しい列を参照しない

## Deploy・rollback

- deploy前提: notice 030 の反映済み（2026-12-25 10:33 JST、`852f5ef`）。**同日21:15 JST予定の夜間バッチ確認で問題がないことを確かめてから反映したい**
- deploy手順の変更: なし
- rollback方法: `npm run deploy -- -RollbackTo 852f5ef60f6c81d80a501eb384e57a565621bd54`（image rollback）
- image rollbackとdata rollbackの区別: image rollback のみで旧動作へ戻る。追加した列は残るが、旧コードは参照しない
- rollback後の注意: 旧コードで過去の購入を取り消すと数量の全量を引くため、残数が少なく出ることがある（0未満にはならない）。在庫のなおしで直せる
- rollback後に再反映する場合: 旧コードは基準と `stock_counted_at` を更新しない。新しいコードは、基準からの計算が現在の残数と0.05より多くずれていれば、現在の補正値を基準に取り直す
- rollback不能条件: なし

## Health・テスト

- health contract変更: なし
- 実施テスト（Claude、2026-12-25、アプリ側PCのDocker。使い捨てのPostgreSQL 16を使用。本番への接続なし）:
  - **修正前の再現**: 1回目の提出分のテスト12件は、修正前（`852f5ef`）のコードで8件が失敗。差し戻し対応で追加した8件は、`f338c1d` のコードで5件が失敗（残り3件は維持確認）。2回目の差し戻し対応で追加した5件のうち、混在・数えなおしの4件は `160f3a9` のコードで失敗。残り1件（切れている品目の訂正後に消費ペースを直す）は修正途中に見つけた問題の回帰テストで、`160f3a9` では実行していない
  - **全テスト**: `00e3cb3` で `apps/api` 273件すべて成功（38ファイルを5つの独立したDBに分けて並列実行、`TZ=Asia/Tokyo`）
  - **既存テストの変更**: 5件で、前日や2020年の日付の購入が全量加算される前提だったため、日付を当日に変えた。検証の目的（二重加算しない、確定し直せる等）と期待値は変えていない。
    2回目の差し戻し対応で、廃止した関数を直接呼んでいた `stockCalc.accumulation.test.ts` のテストを、本番の経路と同じ `changeCountedPurchaseQty` を呼ぶ形に変えた（期待値は同じ）
  - **型チェック**: `apps/api` の `tsc --noEmit` でエラー0
  - **migration**: 全migration適用後のDBと `schema.prisma` の差分なし
  - **Docker build**: `00e3cb3` を `git archive` で取り出した build context で成功
  - **コンテナ起動**: runtime image を空のDBに接続して起動し、migration 19件適用、`GET /health` 200。API経由で SH031-B02 の操作（移行前の20日前の1個がある状態で5日前1個・今日2個を登録 → 2.5、移行前を取り消し → 2.5、5日前を取り消し → 2）を確認。SH031-B01 の操作は `160f3a9` のimageで確認済み（0 → 1 → 0.5）
  - 検証用のコンテナ・ネットワーク・image・DBはすべて削除済み
- 未実施: 旧imageを新しい列のあるDBで起動する rollback の実演、本番データでの試算

反映後に確認したいこと: `/health` 200、migration の適用、反映前後で `stock_snapshots` の残数が変わっていないこと（日付をまたがない場合）、当夜の `daily_batch` の `job_end` が成功であること。

## Log・監視

- log量/形式/保存先変更: なし
- 新しいalert条件: なし

## Client配信

- 必要性: 本変更の動作には不要。同じcommitの mobile の修正（品目編集画面）は client release 020（Androidのみ）として別承認で配信する
- 前後関係: どちらが先でもよい（APIの要求・応答の形に変更がないため）

## 既知の制約

- 反映前に登録済みの購入と、消費ペースの変更・休止からの再開などで基準を取り直す前に登録した購入は、1件ずつの消費をたどり直せない。取り消し・訂正では、基準の時点の残数を数量の差だけ直す（0未満にはしない）。
  基準の時点までに消費された分は区別できないため、基準の残数に旧方式の加算による過大・過小が含まれていれば、そのずれは残る（在庫のなおしで直せる）
- 基準より前の日付の購入は、基準の日に加わったものとして計算する（数えなおした値に含まれていたかを判断できないため）

## 差し戻しへの対応（1回目、2026-12-25。`f338c1d` → `160f3a9`）

差分は `apps/api/prisma/`（schema・migrationの置き換え）、`apps/api/src/services/stockCalc.ts`、`candidateIntake.ts`、`routes/purchases.ts`、テスト1ファイル（`purchaseBackdate.http.test.ts`）。依存・設定の変更なし。

- **SH031-B01（過去購入の取り消し時の在庫計算）**: 登録時の加算量は、他の購入が消費を引き受けている間だけ正しい値であり、消費期間が重なる購入を取り消すと合わなくなる。
  加算量を記録する方式をやめ、基準から購入をたどり直す方式に変えた。取り消し・数量訂正・取込候補の取り消しで共通の関数（`changeCountedPurchaseQty`）を使う
- 回帰テスト（すべて `f338c1d` で失敗し、修正後に成功）:
  - 指摘のケース（10日前・5日前を登録し、10日前を取り消す → 0.5）
  - 数量訂正（20日前の2個を1個に → 0.5、2個に戻す → 1）
  - 取込候補の確定の取り消し、夜間バッチで反映した購入の取り消し
  - 登録・訂正・取り消しをランダムな順で行う25通り（各8操作）で、操作ごとに、残った購入から別の方法（1日ずつ消費を進める）で求めた残数と一致すること
- 維持確認のテスト: 数えなおす前の購入の取り消しで残数が変わらない、消費ペースの変更後の登録と取り消しで元の残数へ戻る、列の追加前に登録された購入の取り消し

## 差し戻しへの対応（2回目、2026-12-25。`160f3a9` → `00e3cb3`）

差分は `apps/api/src/services/stockCalc.ts` とテスト2ファイル（`purchaseBackdate.http.test.ts`、`stockCalc.accumulation.test.ts`）。migration・schema・依存・設定の変更なし。

- **SH031-B02（新旧方式が混在する場合の在庫計算）**: 移行前の購入を取り消すと今日の残数を直接減らしていたため、基準からの計算と合わなくなり、次の操作で基準が取り直され、新方式の購入がたどり直しの対象から外れていた。
  基準に含まれる購入の取り消し・訂正では、今日の残数ではなく**基準の時点の残数**を数量の差だけ直し、新方式の購入は対象に残したままたどり直すようにした
- あわせて直した点:
  - 数えなおした値が基準のときは、それより前の購入を取り消しても残数を変えない
  - 切れている品目の購入を訂正したとき、不足分を捨てずに補正値へ反映する（後で消費ペースを直したときに、実在しない在庫が出るのを防ぐ）
- **指摘の期待値との違い**: 指摘の表では「移行前の1個を取り消す → 1.5、5日前を取り消す → 1.0」だが、修正後は **2.5 → 2.5 → 2.0** になる。
  - 両方を取り消した後に残る購入は「今日の2個」だけなので、残数は2.0が正しい
  - 2.5の内訳は、5日前の1個の残り0.5と今日の2個で、移行前の1個は使い切っていて残数に含まれていない。取り消しても引く分がない
  - 表の値は、使い切った1個を今日の残数から引く計算（従来方式の全量減算）で、SH031-B01で直した誤りと同じ種類になる
- 回帰テスト: 移行前の購入が使い切り済みの場合と残っている場合の取り消し、移行前の購入の数量訂正（増やす・戻す）、数えなおす前の購入の取り消し。ランダムな操作順のテストは、移行前の購入がある状態から始まる15通りを加えて45通りにした

## 提出前セルフチェック

正本: `C:\work\PRG\Sakura\Dev\vps-server-management\docs\templates\server_change_notice_pre_submission_checklist.md`（checklist_version: 2）

- [x] release全commitとbuild入力差分を確認した（`apps/api/prisma/`、`apps/api/src/`。他は mobile と ops 記録）
- [x] source commitをremoteの `main` へpushした
- [x] lockfileと全workspace manifestを含む実際のbuild contextでbuildした
- [x] Dockerfile、Compose、runtime user、OS package、起動commandの差分なし
- [x] port、bind、domain、TLS、health、認証不要endpointの差分なし
- [x] 永続データの計算を変えるためL3とした
- [x] 同時実行・二重実行・途中失敗の既存テスト（同時購入、夜間バッチの二重起動、失敗後の再実行）が引き続き成功することを確認した
- [x] image rollback と data rollback を分けて記載した
- [x] app owner、VPS review、production承認、client配信承認を分離した
- [x] `deployment_status: not_started` であることを確認した
- [x] secret非混入とtracked working tree cleanを確認した（未追跡は `ops/production-db-operations/` のみで、artifact対象外）

未確認・該当なしの理由:
- dependency: 変更なし
- `tools/review_notice_preflight.ps1`: アプリ側PCでは未実行（PowerShell 7が無いため）。2回目の提出分までVPS管理側で実行され、blocker 0件

## レビュー・承認の記録

- app owner: 修正・プッシュ・本通知書の作成を了承（2026-12-25）。production反映は条件付きで承認（030の確認が正常なこと。VPS管理側の台帳に記録）
- VPS review: 1回目 blocked（2026-12-25、`f338c1d`、SH031-B01）→ `160f3a9` で解消。2回目 blocked（2026-12-25、`160f3a9`、SH031-B02）→ `00e3cb3` で対応 → production反映まで完了
- production approval: 承認済み（条件付き、上記）
- production反映: VPS管理側が 2027-01-01 07:05 JST に `00e3cb3` を反映。migration 19件完了、Health 200、起動エラー0件、残数の変化なし、DB backup・旧image保全済みの報告を受領。反映後の夜間バッチとGAS取込の確認は同日 21:15 JST に予定
- client配信 approval: 未承認

## 反映後のアプリ側確認（read-only、2027-01-01 07時台）

- 稼働中のimage tagは `git-00e3cb3…`、再起動0回、エラーログ0件、`GET /health` 200
- migration 19件すべて完了。`20261225190000_add_stock_replay_anchor` は 07:05:50 JST に適用
- `stock_counted_at`・`stock_anchor_at`・`stock_anchor_qty` の3列があり（すべて nullable）、既存の91購入・37品目状態ではすべて null。`applied_stock_qty` は存在しない
- `stock_snapshots` の最終更新は 2026-12-31 19:55 JST（反映前の夜間バッチ）で、反映による書き換えなし
- 書き込み操作は行っていない（production_change: none）
- 未確認: 反映後の夜間バッチ、新しい計算での実際の購入登録・取り消し
