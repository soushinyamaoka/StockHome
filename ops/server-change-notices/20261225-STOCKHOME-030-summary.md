# Server Change Notice

record_type: server_change

template_type: full

policy_bundle_version: 2026-09-05.1

notice_id: 20261225-STOCKHOME-030

app: stockhome

source_branch: main

source_commit: 852f5ef60f6c81d80a501eb384e57a565621bd54

production_baseline_commit: 6512adfa38f9a68fea147dcf101ab848e5a32498

release_commits: 6512adfa38f9a68fea147dcf101ab848e5a32498..852f5ef60f6c81d80a501eb384e57a565621bd54

impact_level: L3

status: ready_for_review

created_by: Claude

production_change: required

vps_management_handoff: required

deployment_status: verified

## 変更概要

アプリ全体の調査で見つかった不具合5件の修正（`5c66dda`、差し戻し対応 `852f5ef`）。

1. **パスワード変更**: 「現在のパスワード」が違うときの応答を 401 から 400 に変える。アプリは認証付きリクエストの 401 をログイン切れと判断してログアウトするため、入力ミスだけでログアウトしていた
2. **夜間バッチのプッシュ対象の判定**: 「前回の snapshot が非アラート」から「まだプッシュしていない（`stock_snapshots.push_notified_at` が null）」へ変える。日中の再計算で先にアラートになった品目と、スヌーズ明けの品目が、プッシュされずに漏れていた。
   通知対象から外れた品目（在庫回復・スヌーズ・通知OFF）は、夜間バッチが印を null に戻す。品目ごとに全通知先の結果を集計し、受理が無く失敗だけがある品目は、印を付けず翌晩に再送する（端末が無い通知先は成功にも失敗にも数えない）
3. **取込候補の確定**: 購入の作成・在庫の加算・候補の状態更新を、候補行のロックを取った1つの transaction にまとめる。同時実行や途中失敗で購入が二重に登録され得た。読み取り後に候補の数量・金額・日付等が更新されていた場合も 409 で中止する。確定済みの候補への「無視」は 409 で拒否する。発送メールによる候補の更新も、確定・無視済みの行を巻き戻さない条件付き更新にする
4. **注文番号の無いメールの重複判定**: 条件に商品名を加える（1通に複数商品があると2品目以降を捨てていた）。日付の範囲も JST の1日に合わせる（9時間ずれていた）
5. **新規登録の廃止**: `POST /api/auth/register` を削除する。誰でも家庭を作って管理者になれ、メールアドレスを知っていれば他の家庭の利用者を自分の家庭へ追加して無効化できた。家族の追加（管理者による `POST /api/users`）は変えない

## 変更理由

app owner からの「不具合や要改善点がないか探してください」との依頼（2026-12-25）。報告のうえ、この5件の修正と、5を新規登録の廃止で直すことについて app owner の了承を得た。

## server_impact判定

server_impact: approval_required

判定理由: 本番APIのコード変更と migration（列追加と既存行の更新）があり、image再build・再起動と migration 適用が必要。

impact_level の判断: **L3**。認証不要 endpoint の削除、通知対象の判定の変更、永続データの更新を伴う migration を含むため。

## 現在と変更後

| 項目 | 現在（`6512adf`） | 変更後（`852f5ef`） |
|---|---|---|
| `POST /api/auth/change-password` で現在のパスワードが違う | 401 | 400（本文の文言は同じ） |
| `POST /api/auth/register` | 認証不要で利用者と家庭を作成 | 404（削除） |
| プッシュの対象 | 前回 snapshot が非アラートの品目 | `push_notified_at` が null のアラート品目 |
| 候補の確定 | 購入作成と状態更新が別々、ロックなし | 1つの transaction、候補行ロック。後から来た要求は 409 |
| 確定済み候補の無視 | 200（状態を上書き） | 409 |
| 注文番号なしメールの重複判定 | 件名・日付（UTC基準で9時間ずれ） | 件名・日付（JST）・商品名 |
| LINE（ReadyGo）通知 | アラート中の全品目 | 変更なし |

## 影響対象

- service/container: `stockhome-api-prod`（image再build・再作成）。`stockhome-postgres-prod` は migration のみ
- URL/port/bind/domain/TLS: 変更なし
- health: 変更なし
- 認証不要endpoint: `/api/auth/register` を削除（減るのみ。追加なし）
- cron/timer/worker: 夜間バッチの時刻・手順・ログeventは変更なし。プッシュ対象の判定のみ変わる
- dependency: なし（`6512adf..852f5ef` で `package.json`・`package-lock.json`・Dockerfile・compose に差分なし）
- data/DB/volume: `stock_snapshots` に `push_notified_at` 列を追加し、アラート中の行に適用時刻を入れる
- log/monitoring: event の追加・削除なし。`daily_batch` のプッシュ件数の意味は「未プッシュのアラート品目」になる
- GAS（bridge）: 変更なし。`/api/bridge/*` の要求・応答の形も変更なし

## production変更

- 必要性: あり
- 想定作業: 通常のAPI deploy（`npm run deploy -- -Commit 852f5ef60f6c81d80a501eb384e57a565621bd54`）。起動時の `prisma migrate deploy` で migration が適用される
- 適用されるmigration: `20261225120000_add_stock_snapshot_push_notified_at`（1件）
- downtime: 既存と同じ（brief-restart）
- maintenance window: 不要。夜間バッチ（19:55 JST）とGASの配信（20時台）の時間帯は避けたい

## 利用者への影響

- user_maintenance_impact: possible
- 対象利用者・機能: 単一世帯。反映時の短い再起動の間、アプリの読み込み・保存と Muse からの問い合わせが一時的に失敗する可能性がある（再試行で回復）
- 反映後: プッシュ通知の漏れが無くなる分、件数が増えることがある。反映した時点でアラート中の品目（2026-12-25の参照で33品目中15品目）は通知済みとして扱い、当夜の一斉プッシュを避ける
- 注文番号の無いメールのうち、GASが再送する範囲（直近3日分）に今まで捨てていた商品があれば、反映後の取込で候補に加わり、条件を満たせば自動確定で在庫に加算される
- 通知方法: 不要

## env・secret contract

- 変更: なし
- provisioning/rotation: 不要

secret値は記載していない。検証では使い捨ての値のみを使用した。

## Data・migration・backup

- schema/format変更: `stock_snapshots.push_notified_at`（nullable の timestamp）の追加
- migration の内容:
  1. `ALTER TABLE "stock_snapshots" ADD COLUMN "push_notified_at" TIMESTAMP(3)`
  2. `UPDATE "stock_snapshots" SET "push_notified_at" = CURRENT_TIMESTAMP WHERE "alert_needed" = true`
- データ書き込み: 上記2は新しい列だけを更新し、既存の列は変えない（対象は最大でも品目数＝33行）。反映後は夜間バッチがこの列を更新する
- 途中失敗: 失敗した場合はAPIが起動しないため、deploy手順の失敗として扱う。適用状態は `_prisma_migrations` と列の有無で確認し、対処は VPS管理側と相談する
- backup: deploy前の既存のDB backup手順に従う。追加のbackup対象はない
- 過去データの修正: なし（過去に捨てられたメールの商品や、過去の二重登録の有無は本変更では扱わない）
- backward compatibility: 旧コードは新しい列を参照しない

## Deploy・rollback

- deploy前提: notice 029 の反映済み（2026-12-25 のread-only確認で、稼働中のimage tagは `git-6512adf…`、最新migrationは `20261126180000_add_api_token_last_alerted_at`）
- baselineの補足: VPS管理側の `production_deployments.yaml` は、アプリ側PCの控えでは `85c5f8f` のまま。上記の稼働中imageを baseline とした
- deploy手順の変更: なし
- rollback方法: `npm run deploy -- -RollbackTo 6512adfa38f9a68fea147dcf101ab848e5a32498`（image rollback）
- image rollbackとdata rollbackの区別: image rollback のみで旧動作へ戻る。追加した列は残るが、旧コードは参照しない。rollback中は印が更新されないため、その後に再反映した場合、在庫が一度回復して再びアラートになった品目のプッシュが1回漏れる可能性がある
- 反映後に新しいコードで確定した購入や取り込んだ候補は、rollbackしても残る（正規のデータであり、削除は不要）
- rollback不能条件: なし

## Health・テスト

- health contract変更: なし
- 実施テスト（Claude、2026-12-25、アプリ側PCのDocker。使い捨てのPostgreSQL 16を使用）:
  - **修正前の再現**（`5c66dda` の時点）: 追加したテスト11件を修正前のコードで実行し、9件が失敗することを確認（例: 同じ候補の3件同時確定で購入が3件作成、パスワードの入力ミスで401、注文番号なしメールの3商品のうち1件だけ保存）。残り2件は修正前から成功する動作の維持確認
  - **全テスト**: `852f5ef` で `apps/api` 248件すべて成功（37ファイルを5つの独立したDBに分けて並列実行、`TZ=Asia/Tokyo`）。`apps/mobile` 62件すべて成功
  - **型チェック**: `apps/api` の `tsc --noEmit` でエラー0
  - **migration**: 全migration適用後のDBと `schema.prisma` の差分なし。直前のmigrationまで適用したDBにアラート中・非アラートの行を入れて適用し、アラート中の行だけに時刻が入ることを確認
  - **Docker build**: `5c66dda` と `852f5ef` をそれぞれ `git archive` で取り出した build context で成功
  - **コンテナ起動**: runtime image を空のDBに接続して起動し、migration 18件適用、`GET /health` 200、`/api/auth/register` 404（利用者は増えない）、ログイン 200、現在のパスワード誤り 400、正しい変更 200 を確認（`5c66dda`）。`852f5ef` でも migration 18件適用、`GET /health` 200、`/api/auth/register` 404 を再確認
  - 検証用のコンテナ・ネットワーク・image・DBはすべて削除済み
- 未実施: 旧imageを新しい列のあるDBで起動する rollback の実演、実端末へのプッシュ到達、実メールでの取込

反映後に確認したいこと: `/health` 200、migration の適用、`/api/auth/register` が404、当夜の `daily_batch` の `job_end` が成功であること。

## Log・監視

- log量/形式/保存先変更: なし
- 新しいalert条件: なし

## Client配信

- 必要性: 本変更の動作には不要。ログイン画面の「新しい家庭ノートをつくる」を消すための client release を、反映後に別承認で行う予定
- 前後関係: server が先。旧clientで登録を試すとエラーになるだけで、他の機能に影響しない。旧clientでもパスワード変更の修正は有効

## 差し戻しへの対応（1回目、2026-12-25。`5c66dda` → `852f5ef`）

差分は `apps/api/src/services/batch.ts`、`apps/api/src/services/candidateIntake.ts`、対応するテスト2ファイル、mobile 1ファイル（確定失敗時に一覧を読み直す。client配信時に有効）。migration・依存・設定の変更なし。

- **SH030-B01（プッシュの再送漏れ）**: 端末の無い通知先を「処理済み」に数えていたため、他の通知先の全失敗が隠れていた。品目ごとに全通知先を集計し、
  受理が1件でもあれば通知済み、受理が無く失敗があれば翌晩に再送、全員に端末が無ければ通知済み（従来どおり）とした
  - 回帰テスト: 「Aが全失敗・Bに端末なし → 翌晩も対象、受理後は対象外」（修正前のコードで失敗、修正後に成功）、「A・Bとも失敗 → 再送、片方だけ受理 → 再送しない」
  - 制約: 印は品目単位のため、一部の通知先だけが受理した場合、失敗した側には再送しない（受理した側への重複通知を避けるため）
- **SH030-B02（候補確定時の競合）**: ロック取得後に候補を読み直し、計算の元にした値（検出数量・検出金額・金額の根拠・配送状態・メール日時）が変わっていれば 409 で中止する。
  手動確定では「一覧を更新して、もう一度確定してください」と返す。自動確定では何も登録せずに終え、候補を更新した側の処理が新しい内容で自動確定を試みる
  - 回帰テスト: 別の transaction が候補行のロックを持つ間に確定を始め、ロック待ちに入ったことを `pg_stat_activity` で確かめてから数量・状態を更新 → 409、購入0件。
    再度の確定で新しい数量・配送状態の購入が1件できる（修正前のコードで失敗、修正後に成功）

## 提出前セルフチェック

正本: `C:\work\PRG\Sakura\Dev\vps-server-management\docs\templates\server_change_notice_pre_submission_checklist.md`（checklist_version: 2）

- [x] release全commitとbuild入力差分を確認した（`apps/api/prisma/`、`apps/api/src/`、`packages/shared/src/schemas/auth.ts`。他は mobile と docs・ops 記録）
- [x] source commitをremoteの `main` へpushした
- [x] lockfileと全workspace manifestを含む実際のbuild contextでbuildした
- [x] Dockerfile、Compose、runtime user、OS package、起動commandの差分なし
- [x] port、bind、domain、TLS、healthの差分なし。認証不要endpointは1つ減る
- [x] 同時実行・途中失敗・再実行の整合性を確認した（候補確定は1 transaction。ロック取得後に候補の内容を照合。ロック順は既存の取消処理と同じ「候補→品目→購入」）
- [x] 夜間バッチが途中で失敗した場合、印の付かなかった品目は次回に再び対象になる（送信直後に失敗すると、同じ通知が翌晩もう一度届くことがある）
- [x] image rollback と data rollback を分けて記載した
- [x] app owner、VPS review、production承認、client配信承認を分離した
- [x] `deployment_status: not_started` であることを確認した
- [x] secret非混入とtracked working tree cleanを確認した（未追跡は `ops/production-db-operations/` のみで、artifact対象外）

未確認・該当なしの理由:
- dependency: 変更なし
- `tools/review_notice_preflight.ps1`: アプリ側PCでは未実行（PowerShell 7が無いため）。1回目の提出分はVPS管理側で実行され、blocker 0件

## レビュー・承認の記録

- app owner: 5件の修正とプッシュ・本通知書の作成を了承（2026-12-25）。production反映はVPS管理側で実施
- VPS review: 1回目 blocked（2026-12-25、`5c66dda`、SH030-B01・SH030-B02）→ 対応済み（上記「差し戻しへの対応」）→ production反映まで完了
- production反映: VPS管理側が 2026-12-25 10:33 JST に `852f5ef` を反映。直前のDB backup、migration 18件、アラート中15件への時刻設定、`/health` 200、起動エラーログ0件の報告を受領。GAS取込は 2027-01-01 06:39 JST の定期実行で候補0件・エラー0件の報告を受領。夜間バッチは下記のアプリ側確認で成功を確認
- client配信 approval: 未承認（反映後に別途）

## 反映後のアプリ側確認（read-only、2026-12-25）

- 稼働中のimage tagは `git-852f5ef…`、再起動0回
- `GET /health` 200、認証なしの `GET /api/items`・`GET /api/stocks` 401、`POST /api/auth/register` 404
- `stock_snapshots` 33行のうちアラート中15行すべてに `push_notified_at` があり、非アラートの行には無い
- 書き込み操作は行っていない
- 未確認: 当夜の夜間バッチ、実端末でのパスワード変更・候補の確定

## 夜間バッチの確認（read-only、2027-01-01）

- `batch_run_status` の最新は 2026-12-31 19:55:01 JST の `success`（所要 1605ms、エラーなし）。031 反映前なので `852f5ef` での実行
- プッシュの送信記録は 2026-12-25・12-29・12-31 の 19:55 JST 台にあり、すべて `ok`
- 有効な品目でアラート中の14件: 通知オンの8件はすべて `push_notified_at` あり、残り6件は通知オフのため印なし（仕様どおり）
- 書き込み操作は行っていない（production_change: none）
