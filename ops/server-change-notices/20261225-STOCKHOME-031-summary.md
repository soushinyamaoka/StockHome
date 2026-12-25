# Server Change Notice

record_type: server_change

template_type: full

policy_bundle_version: 2026-09-05.1

notice_id: 20261225-STOCKHOME-031

app: stockhome

source_branch: main

source_commit: f338c1d338f499bb404a2d99b89532738f6b454f

production_baseline_commit: 852f5ef60f6c81d80a501eb384e57a565621bd54

release_commits: 852f5ef60f6c81d80a501eb384e57a565621bd54..f338c1d338f499bb404a2d99b89532738f6b454f

impact_level: L3

status: ready_for_review

created_by: Claude

production_change: required

vps_management_handoff: required

deployment_status: not_started

## 変更概要

過去の日付の購入を登録したときの在庫計算を直す（`f338c1d`）。

1. **加算する量**: 在庫が切れていた期間のある品目や、初めて購入を登録する品目では、購入が在庫に加わった日から今日までに消費したはずの分を除いて足す。
   在庫が切れていなければ、従来どおり全量を足す。手動登録・取込候補の確定・夜間バッチの反映で共通
2. **加算した量の記録**: 実際に足した量を `purchase_logs.applied_stock_qty` に残し、数量の訂正・購入の取り消し・候補確定の取り消しで、その量をもとに在庫を戻す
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

| 項目 | 現在（`852f5ef`） | 変更後（`f338c1d`） |
|---|---|---|
| 在庫0の品目に、5日前の購入1個を登録 | 残数 1 | 残数 0.5 |
| 在庫0の品目に、20日前の購入1個を登録 | 残数 1 | 残数 0 |
| 在庫が切れていない品目に、過去の購入を登録 | 全量を加算 | 同じ |
| 今日の日付の購入 | 全量を加算 | 同じ |
| 最後に数えた日（在庫補正）より前の購入を後から登録 | 全量を加算 | 同じ |
| 購入の取り消し | 購入数量の全量を引く | 実際に足した量を引く |
| 購入数量の訂正 | 差分をそのまま増減 | 登録時に消費済みとした分を除いて増減 |

## 影響対象

- service/container: `stockhome-api-prod`（image再build・再作成）。`stockhome-postgres-prod` は migration のみ
- URL/port/bind/domain/TLS/health/認証不要endpoint: 変更なし
- cron/timer/worker: 夜間バッチの時刻・手順・ログeventは変更なし。反映予定日を過ぎてから反映される購入の加算量だけが変わる
- dependency: なし（`852f5ef..f338c1d` で `package.json`・`package-lock.json`・Dockerfile・compose に差分なし）
- data/DB/volume: `purchase_logs` に nullable の列を1つ追加
- API応答: 項目の追加・削除なし（`applied_stock_qty` は返さない）
- log/monitoring: 変更なし
- GAS（bridge）: 変更なし

## production変更

- 必要性: あり
- 想定作業: 通常のAPI deploy（`npm run deploy -- -Commit f338c1d338f499bb404a2d99b89532738f6b454f`）。起動時の `prisma migrate deploy` で migration が適用される
- 適用されるmigration: `20261225180000_add_purchase_applied_stock_qty`（1件）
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

- schema/format変更: `ALTER TABLE "purchase_logs" ADD COLUMN "applied_stock_qty" DOUBLE PRECISION`（nullable、既定値なし）
- 既存データの書き換え: なし。既存の購入は null のままで、取り消し・訂正時は「全量を足した」とみなす（従来の動作と同じ）
- 過去に多めに加算された在庫の補正: 行わない（利用者が「在庫のなおし」で直せる）
- transaction・同時実行: 加算量の計算・補正値の更新・購入行の作成は、従来と同じく品目行ロックを取った1つの transaction で行う。ロック順は変更なし
- 途中失敗: migration が失敗した場合はAPIが起動しないため、deploy手順の失敗として扱う
- backup: deploy前の既存のDB backup手順に従う
- backward compatibility: 旧コードは新しい列を参照しない

## Deploy・rollback

- deploy前提: notice 030 の反映済み（2026-12-25 10:33 JST、`852f5ef`）。**同日21:15 JST予定の夜間バッチ確認で問題がないことを確かめてから反映したい**
- deploy手順の変更: なし
- rollback方法: `npm run deploy -- -RollbackTo 852f5ef60f6c81d80a501eb384e57a565621bd54`（image rollback）
- image rollbackとdata rollbackの区別: image rollback のみで旧動作へ戻る。追加した列は残るが、旧コードは参照しない
- rollback後の注意: 新しいコードで「消費済みの分を除いて」登録した購入を、旧コードで取り消すと全量を引くため、残数が少なく出ることがある（0未満にはならない）。在庫のなおしで直せる
- rollback不能条件: なし

## Health・テスト

- health contract変更: なし
- 実施テスト（Claude、2026-12-25、アプリ側PCのDocker。使い捨てのPostgreSQL 16を使用。本番への接続なし）:
  - **修正前の再現**: 追加したテスト12件を修正前のコードで実行し、8件が失敗することを確認。残り4件は従来から正しい動作（在庫が切れていない、今日の購入、数えた日より前の購入、休止中）の維持確認
  - **全テスト**: `apps/api` 260件すべて成功（38ファイルを5つの独立したDBに分けて並列実行、`TZ=Asia/Tokyo`）。手動登録・候補確定・夜間バッチの3経路、登録順の違い、訂正・取り消しを含む
  - **既存テストの変更**: 5件で、前日や2020年の日付の購入が全量加算される前提だったため、日付を当日に変えた。検証の目的（二重加算しない、確定し直せる等）と期待値は変えていない
  - **型チェック**: `apps/api` の `tsc --noEmit` でエラー0
  - **migration**: 全migration適用後のDBと `schema.prisma` の差分なし
  - **Docker build**: `f338c1d` を `git archive` で取り出した build context で成功
  - **コンテナ起動**: runtime image を空のDBに接続して起動し、migration 19件適用、`GET /health` 200。API経由で5日前の購入1個を登録 → 残数0.5・`applied_stock_qty` 0.5、取り消し → 残数0 を確認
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

- 計算には現在の消費ペースを使う。過去にペースを変えた品目や、休止・再開をした品目では、昔の購入の加算量に誤差が出ることがある（加算量は0以上、購入数量以下に収まる）
- 残数0として登録された購入の数量を後から増やすと、増やした分がそのまま加わる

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
- `tools/review_notice_preflight.ps1`: 未実行（アプリ側PCにPowerShell 7が無いため）。VPS管理側での実行をお願いしたい

## レビュー・承認の記録

- app owner: 修正・プッシュ・本通知書の作成を了承（2026-12-25）。production反映は未承認
- VPS review: 未
- production approval: 未承認
- client配信 approval: 未承認
