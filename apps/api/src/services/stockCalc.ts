// 在庫計算サービス
// GAS 版 StockService.gs / PurchaseService.updateCountedInInventory の移植
//
// 在庫計算ロジック（仕様書 Section 13）:
//   1. counted_in_inventory = true の最新購入履歴を使う
//   2. manual_override_qty がある場合は補正日時起点で優先
//   3. 推定消費量 = 経過日数 / days_per_unit
//   4. 推定残数が負なら 0
//   5. 推定残日数 = max(0, 推定残数 * days_per_unit)
//   6. アラート: 残日数 <= lead_days + safety_days OR 残数 <= しきい値
//   例外: is_inventory_unknown は常にアラート無効 /
//         inventory_effective_at から3日以内は通知抑止
//
// 買い足し累積: counted 化する購入は「直前の推定残数＋今回の購入数」を manual_override_qty
// として積み上げる（setManualOverrideQty）。購入のたびに残数を上書きするのではなく、
// 既存の在庫に買い足した分を足していく（手動・Gmail取込確定・夜間バッチ経由の全ルート共通）。
// 過去の日付の購入は、購入日から今日までに消費した分を除いて足す（purchaseIncrement）。
// 実際に足した量は purchase_logs.applied_stock_qty に残し、訂正・取消で使う。
// 数え直したい場合は既存の「在庫補正」機能（correctionInputSchema）で実数を設定する
import type { Item, ItemRuntimeState, PurchaseLog, Prisma } from '@prisma/client';
import { DEFAULTS } from '@stockhome/shared';
import { prisma } from '../lib/prisma';
import { jstDateOnly } from '../utils/date';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// 任意の日時をJSTカレンダー日付でUTC0時のDateに丸める（utils/date.tsのjstDateOnly、
// TZ環境変数に依存しない実装）。DBのdate型はUTC0時で保持しているため、比較は
// この形式で揃える。
// 今日（JST のカレンダー日付）を UTC 0時の Date で返す
export function todayDateOnly(): Date {
  return jstDateOnly(new Date());
}

// 日付差（a - b、日数）。両方 UTC 0時前提
function diffDays(a: Date, b: Date): number {
  return Math.floor((a.getTime() - b.getTime()) / MS_PER_DAY);
}

export interface StockCalcResult {
  itemId: string;
  calculatedAt: Date;
  latestPurchaseDate: Date | null;
  latestPurchaseQty: number | null;
  estimatedRemainingQty: number | null;
  estimatedDaysLeft: number | null;
  predictedOutOfStockDate: Date | null;
  lowStockThresholdQty: number | null;
  daysAlertNeeded: boolean;
  qtyAlertNeeded: boolean;
  alertNeeded: boolean;
}

type ItemWithState = Item & {
  runtimeState: ItemRuntimeState | null;
};

// counted_in_inventory=true の最新購入（purchased_at 降順の先頭）
export async function getLatestCountedPurchase(
  tx: Prisma.TransactionClient,
  itemId: string
): Promise<PurchaseLog | null> {
  return tx.purchaseLog.findFirst({
    where: { itemId, countedInInventory: true },
    orderBy: [{ purchasedAt: 'desc' }, { createdAt: 'desc' }],
  });
}

// 消費を計算する最終日。休止中の品目は休止した日で止める
function consumptionToday(item: Item, today: Date): Date {
  if (item.consumptionPausedAt == null) return today;
  return new Date(Math.min(today.getTime(), jstDateOnly(item.consumptionPausedAt).getTime()));
}

// 在庫計算の起点。補正と最新購入のうち「より新しい基準イベント」を採る。
// 通常、counted 化した購入は登録時に setManualOverrideQty で「直前残数＋購入数」を
// 補正値として積み上げるため override が常に最新となるが、念のためのフォールバックとして
// 万一 override 側が更新されないまま古い状態で残った場合でも、より新しい購入があれば
// そちらを優先する（例: 外部要因で override 更新が失敗した場合等）。
// counted は、購入の積み上げではなく、利用者が数えた値などを起点にしているとき true
function resolveStockOrigin(
  item: ItemWithState,
  latestPurchase: PurchaseLog | null
): (StockEvent & { counted: boolean }) | null {
  const state = item.runtimeState;
  if (state?.manualOverrideQty != null && state.manualOverrideAt != null) {
    // 補正の基準日（JSTのカレンダー日付、todayDateOnlyと同じ丸め方に揃える）。
    // 以前はUTC日付で丸めていたため、JST 0時〜9時台に書き込まれた補正が
    // todayDateOnly()（JST基準）とズレて即座に1日分減衰する不具合があった（修正済み）
    const date = jstDateOnly(state.manualOverrideAt);
    if (!latestPurchase || diffDays(latestPurchase.purchasedAt, date) <= 0) {
      return {
        date,
        qty: state.manualOverrideQty,
        counted: !isAccumulatedOverrideReason(state.manualOverrideReason),
      };
    }
  }
  return latestPurchase
    ? { date: latestPurchase.purchasedAt, qty: latestPurchase.qty, counted: false }
    : null;
}

// 1品目の在庫を計算する（純粋計算。DB 書き込みなし）
export function calculateStock(
  item: ItemWithState,
  latestPurchase: PurchaseLog | null,
  today: Date = todayDateOnly()
): StockCalcResult {
  const daysPerUnit = item.daysPerUnit > 0 ? item.daysPerUnit : 1;
  const threshold = item.lowStockThresholdQty;
  const paused = item.consumptionPausedAt != null;
  const calculationToday = consumptionToday(item, today);

  const result: StockCalcResult = {
    itemId: item.id,
    calculatedAt: new Date(),
    latestPurchaseDate: null,
    latestPurchaseQty: null,
    estimatedRemainingQty: null,
    estimatedDaysLeft: null,
    predictedOutOfStockDate: null,
    lowStockThresholdQty: threshold ?? null,
    daysAlertNeeded: false,
    qtyAlertNeeded: false,
    alertNeeded: false,
  };

  const origin = resolveStockOrigin(item, latestPurchase);
  // 購入履歴も（有効な）補正もなければ在庫不明
  if (!origin) return result;

  if (latestPurchase) {
    result.latestPurchaseDate = latestPurchase.purchasedAt;
    result.latestPurchaseQty = latestPurchase.qty;
  }

  // --- 推定残数（起点からの消費を引く） ---
  const daysSinceOrigin = Math.max(0, diffDays(calculationToday, origin.date));
  let estimatedRemainingQty = origin.qty - daysSinceOrigin / daysPerUnit;

  estimatedRemainingQty = Math.max(0, estimatedRemainingQty);
  estimatedRemainingQty = Math.round(estimatedRemainingQty * 100) / 100;

  let estimatedDaysLeft = Math.max(0, estimatedRemainingQty * daysPerUnit);
  estimatedDaysLeft = Math.round(estimatedDaysLeft * 10) / 10;

  const predicted = new Date(today.getTime() + estimatedDaysLeft * MS_PER_DAY);
  const predictedOutOfStockDate = new Date(
    Date.UTC(predicted.getUTCFullYear(), predicted.getUTCMonth(), predicted.getUTCDate())
  );

  // --- 通知判定 ---
  let daysAlertNeeded = estimatedDaysLeft <= item.leadDays + item.safetyDays;
  let qtyAlertNeeded = threshold != null ? estimatedRemainingQty <= threshold : false;
  let alertNeeded = daysAlertNeeded || qtyAlertNeeded;

  // 在庫不明フラグの品目はアラート対象外
  if (item.isInventoryUnknown) {
    daysAlertNeeded = false;
    qtyAlertNeeded = false;
    alertNeeded = false;
  }

  if (paused) {
    daysAlertNeeded = false;
    qtyAlertNeeded = false;
    alertNeeded = false;
  }

  // 最近購入後の通知抑止（inventory_effective_at から3日以内）
  if (alertNeeded && latestPurchase?.inventoryEffectiveAt) {
    const daysSinceEffective = diffDays(today, latestPurchase.inventoryEffectiveAt);
    if (daysSinceEffective >= 0 && daysSinceEffective < DEFAULTS.RECENT_PURCHASE_SUPPRESS_DAYS) {
      daysAlertNeeded = false;
      qtyAlertNeeded = false;
      alertNeeded = false;
    }
  }

  result.estimatedRemainingQty = estimatedRemainingQty;
  result.estimatedDaysLeft = paused ? null : estimatedDaysLeft;
  result.predictedOutOfStockDate = paused ? null : predictedOutOfStockDate;
  result.daysAlertNeeded = daysAlertNeeded;
  result.qtyAlertNeeded = qtyAlertNeeded;
  result.alertNeeded = alertNeeded;
  return result;
}

export async function pauseItemConsumption(
  tx: Prisma.TransactionClient,
  itemId: string,
  householdId: string
): Promise<{ kind: 'not_found' } | { kind: 'inactive' } | { kind: 'ok'; item: Item }> {
  await lockItemForAccumulation(tx, itemId);
  const current = await tx.item.findFirst({ where: { id: itemId, householdId } });
  if (!current) return { kind: 'not_found' };
  if (!current.isActive) return { kind: 'inactive' };
  const item = current.consumptionPausedAt
    ? current
    : await tx.item.update({ where: { id: itemId }, data: { consumptionPausedAt: new Date() } });
  await refreshStockSnapshotForItem(itemId, tx);
  return { kind: 'ok', item };
}

export async function resumeItemConsumption(
  tx: Prisma.TransactionClient,
  itemId: string,
  householdId: string,
  userId: string | null
): Promise<{ kind: 'not_found' } | { kind: 'inactive' } | { kind: 'ok'; item: Item }> {
  await lockItemForAccumulation(tx, itemId);
  const current = await tx.item.findFirst({
    where: { id: itemId, householdId },
    include: { runtimeState: true },
  });
  if (!current) return { kind: 'not_found' };
  if (!current.isActive) return { kind: 'inactive' };
  if (!current.consumptionPausedAt) return { kind: 'ok', item: current };

  const latestPurchase = await getLatestCountedPurchase(tx, itemId);
  const calc = calculateStock(current, latestPurchase);
  if (calc.estimatedRemainingQty != null) {
    const reason = isAccumulatedOverrideReason(current.runtimeState?.manualOverrideReason)
      ? 'purchase_accumulated_resume'
      : 'consumption_resume';
    await setManualOverrideQty(tx, itemId, householdId, calc.estimatedRemainingQty, userId, reason);
  }
  const item = await tx.item.update({ where: { id: itemId }, data: { consumptionPausedAt: null } });
  await refreshStockSnapshotForItem(itemId, tx);
  return { kind: 'ok', item };
}

// 計算結果を stock_snapshot に upsert する
async function saveSnapshot(
  tx: Prisma.TransactionClient,
  householdId: string,
  calc: StockCalcResult
) {
  const data = {
    householdId,
    calculatedAt: calc.calculatedAt,
    latestPurchaseDate: calc.latestPurchaseDate,
    latestPurchaseQty: calc.latestPurchaseQty,
    estimatedRemainingQty: calc.estimatedRemainingQty,
    estimatedDaysLeft: calc.estimatedDaysLeft,
    predictedOutOfStockDate: calc.predictedOutOfStockDate,
    lowStockThresholdQty: calc.lowStockThresholdQty,
    daysAlertNeeded: calc.daysAlertNeeded,
    qtyAlertNeeded: calc.qtyAlertNeeded,
    alertNeeded: calc.alertNeeded,
  };
  await tx.stockSnapshot.upsert({
    where: { itemId: calc.itemId },
    create: { itemId: calc.itemId, ...data },
    update: data,
  });
}

// 指定品目の在庫を再計算し snapshot に即時反映する
// 書き込み系処理（購入登録・補正・候補確定）の直後に呼ぶ
export async function refreshStockSnapshotForItem(
  itemId: string,
  tx: Prisma.TransactionClient = prisma
): Promise<StockCalcResult | null> {
  const item = await tx.item.findUnique({
    where: { id: itemId },
    include: { runtimeState: true },
  });
  if (!item) return null;

  const latestPurchase = await getLatestCountedPurchase(tx, itemId);
  const calc = calculateStock(item, latestPurchase);
  await saveSnapshot(tx, item.householdId, calc);
  return calc;
}

// 品目の「現時点の推定残数」を、保存済み snapshot に頼らずその場で計算する。
// 買い足し累積（積み上げ）計算のベース値取得に使う。呼び出し時点でまだ加味されていない
// 新しい購入を加える"前"の状態を表すため、呼び出し側は対象購入を作成/counted化する前に呼ぶこと。
// ロックは持たないため、直列化が必要な呼び出し元は先に lockItemForAccumulation を呼ぶこと
export async function getCurrentEstimatedRemainingQty(
  tx: Prisma.TransactionClient,
  itemId: string
): Promise<number> {
  const item = await tx.item.findUnique({
    where: { id: itemId },
    include: { runtimeState: true },
  });
  if (!item) return 0;
  const latestPurchase = await getLatestCountedPurchase(tx, itemId);
  const calc = calculateStock(item, latestPurchase);
  return calc.estimatedRemainingQty ?? 0;
}

// 手動補正値（item_runtime_state）を指定の残数で設定する（積み上げ結果の書き込み用）
export async function setManualOverrideQty(
  tx: Prisma.TransactionClient,
  itemId: string,
  householdId: string,
  qty: number,
  byUserId: string | null,
  reason: string
): Promise<void> {
  const rounded = Math.max(0, Math.round(qty * 100) / 100);
  const now = new Date();
  await tx.itemRuntimeState.upsert({
    where: { itemId },
    create: {
      householdId,
      itemId,
      manualOverrideQty: rounded,
      manualOverrideAt: now,
      manualOverrideByUserId: byUserId,
      manualOverrideReason: reason,
    },
    update: {
      manualOverrideQty: rounded,
      manualOverrideAt: now,
      manualOverrideByUserId: byUserId,
      manualOverrideReason: reason,
    },
  });
}

interface StockEvent {
  date: Date;
  qty: number;
}

// 起点（無ければ最初の購入）から end まで消費を順にたどり、end 時点の残数を返す。
// 途中で0になったら、次の購入まで消費は進まない
function simulateRemaining(
  start: StockEvent | null,
  purchases: StockEvent[],
  daysPerUnit: number,
  end: Date
): number {
  // 起点より前・end より後の購入は、それぞれ起点・end の時点で加わったものとして扱う
  const clampedStart = start ? Math.min(start.date.getTime(), end.getTime()) : null;
  const events = purchases
    .map((p) => ({
      time: Math.min(Math.max(p.date.getTime(), clampedStart ?? -Infinity), end.getTime()),
      qty: p.qty,
    }))
    .sort((a, b) => a.time - b.time);
  let level = start?.qty ?? 0;
  let time = clampedStart ?? events[0]?.time ?? end.getTime();
  const consumeUntil = (next: number) => {
    level = Math.max(0, level - (next - time) / MS_PER_DAY / daysPerUnit);
    time = next;
  };
  for (const event of events) {
    consumeUntil(event.time);
    level += event.qty;
  }
  consumeUntil(end.getTime());
  return level;
}

// 購入を1件加えることで、現時点の残数がいくつ増えるかを返す（0以上 qty 以下）。
// 在庫が切れていた期間があると、購入日から今日までの消費分だけ qty より小さくなる
async function purchaseIncrement(
  tx: Prisma.TransactionClient,
  itemId: string,
  purchase: StockEvent
): Promise<number> {
  const item = await tx.item.findUnique({ where: { id: itemId }, include: { runtimeState: true } });
  if (!item) return purchase.qty;
  const latestPurchase = await getLatestCountedPurchase(tx, itemId);
  const origin = resolveStockOrigin(item, latestPurchase);

  let start: StockEvent | null = origin;
  let known: StockEvent[] = [];
  if (origin && purchase.date < origin.date && !origin.counted) {
    // 起点が前回の購入登録で作られた値の場合、それより前の経過は起点からは分からない。
    // 最後に数えた時点（無ければ最初の購入）から、登録済みの購入をたどり直して増分を出す
    const count = await tx.stockCorrectionLog.findFirst({
      where: { itemId },
      orderBy: { correctedAt: 'desc' },
    });
    start = count ? { date: jstDateOnly(count.correctedAt), qty: count.correctedQty } : null;
    known = (
      await tx.purchaseLog.findMany({
        where: {
          itemId,
          countedInInventory: true,
          // 数える前に登録済みの購入は、数えた値に含まれている
          ...(count ? { createdAt: { gt: count.correctedAt } } : {}),
        },
        select: { purchasedAt: true, inventoryEffectiveAt: true, qty: true },
      })
    ).map((p) => ({ date: p.inventoryEffectiveAt ?? p.purchasedAt, qty: p.qty }));
  }

  const end = consumptionToday(item, todayDateOnly());
  const daysPerUnit = item.daysPerUnit > 0 ? item.daysPerUnit : 1;
  const increment =
    simulateRemaining(start, [...known, purchase], daysPerUnit, end) -
    simulateRemaining(start, known, daysPerUnit, end);
  return Math.round(increment * 100) / 100;
}

// 購入を取り消すときに在庫から引く量。列が無かった頃の購入は全量を足していたため qty とみなす
export function appliedStockQtyOf(purchase: { qty: number; appliedStockQty: number | null }): number {
  return purchase.appliedStockQty ?? purchase.qty;
}

// 購入数量を newQty に訂正したあとの「在庫に足した量」。登録時に消費済みとした分は変えない
export function appliedStockQtyAfterEdit(
  purchase: { qty: number; appliedStockQty: number | null },
  newQty: number
): number {
  const consumed = purchase.qty - appliedStockQtyOf(purchase);
  return Math.max(0, Math.round((newQty - consumed) * 100) / 100);
}

// 買い足し累積で設定した補正値かどうか（購入取消時の差し戻し判定に使う）
export function isAccumulatedOverrideReason(reason: string | null | undefined): boolean {
  return !!reason && reason.startsWith('purchase_accumulated');
}

// 積み上げ由来の補正値を deltaQty だけ増減する（購入数量の訂正用）。
// 積み上げ由来（manual_override_reason が purchase_accumulated 系）の場合だけ調整し、
// 手動の在庫補正で設定された値には触れない。manual_override_at は更新しない
// （訂正であって新しい買い足しではないため、消費の起算日を動かさない）。
// 行ロックは取らないため、直列化が必要な呼び出し元は先に lockItemForAccumulation を呼ぶこと
export async function adjustAccumulatedPurchaseQty(
  tx: Prisma.TransactionClient,
  itemId: string,
  deltaQty: number
): Promise<void> {
  const state = await tx.itemRuntimeState.findUnique({ where: { itemId } });
  if (state?.manualOverrideQty != null && isAccumulatedOverrideReason(state.manualOverrideReason)) {
    await tx.itemRuntimeState.update({
      where: { itemId },
      data: { manualOverrideQty: Math.max(0, state.manualOverrideQty + deltaQty) },
    });
  }
}

// 積み上げ由来の補正値から、指定品目の購入取消分を差し引く（購入取消の差し戻し用）。
// 完全に正確な巻き戻しではない（その後の別の積み上げ・補正で上書きされていればズレうる）が、
// 直近の誤登録取り消しという想定用途では妥当な範囲。品目行をロックしてから読み書きするため、
// 同時実行中の購入登録・夜間バッチと競合しない（VPS管理レビューB01対応）
export async function reverseAccumulatedPurchase(
  tx: Prisma.TransactionClient,
  itemId: string,
  qty: number
): Promise<void> {
  await lockItemForAccumulation(tx, itemId);
  await adjustAccumulatedPurchaseQty(tx, itemId, -qty);
}

// 品目単位の直列化ロック（VPS管理レビューB01対応）。
// 同一品目への同時書き込み（手動購入・Gmail確定・夜間バッチが同時に走るケース）で、
// 「読み取り→積み上げ→書き込み」が競合して片方の加算が失われないよう、
// items 行（常に存在する）を SELECT ... FOR UPDATE でロックし、後続の同一品目トランザクションを
// 直列化する。item_runtime_state は初回はまだ行が無いことがあるためロック対象にできない
export async function lockItemForAccumulation(tx: Prisma.TransactionClient, itemId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM items WHERE id = ${itemId} FOR UPDATE`;
}

// 買い足し累積の一連処理（ロック→現時点の推定残数取得→積み上げ書き込み）をまとめた関数。
// 呼び出し元は、購入行の作成と同一トランザクション（tx）内でこれを呼ぶことで、
// 「購入は作成されたが積み上げは書き込まれない」という不整合（VPS管理レビューB01）を防ぐ。
// effectiveDate は購入が在庫に加わった日。戻り値（実際に足した量）は、呼び出し元が
// 購入行の appliedStockQty に保存すること
export async function accumulatePurchaseIntoStock(
  tx: Prisma.TransactionClient,
  itemId: string,
  householdId: string,
  purchaseQty: number,
  byUserId: string | null,
  reason: string,
  effectiveDate: Date
): Promise<number> {
  await lockItemForAccumulation(tx, itemId);
  const baseQty = await getCurrentEstimatedRemainingQty(tx, itemId);
  const appliedQty = await purchaseIncrement(tx, itemId, { date: effectiveDate, qty: purchaseQty });
  await setManualOverrideQty(tx, itemId, householdId, baseQty + appliedQty, byUserId, reason);
  return appliedQty;
}

interface PendingPurchase {
  id: string;
  itemId: string;
  householdId: string;
  qty: number;
}

// 品目1件分の pending 購入（counted_in_inventory=false かつ inventory_effective_at 到来済み）を
// 購入日の古い順に処理する。1品目分をまるごと1トランザクションに包むため、途中で失敗した場合は
// その品目の counted 化・積み上げが両方ロールバックされ、次回バッチで安全に再試行できる
// （VPS管理レビューB01対応。テストから直接呼べるよう個別exportする）。
//
// 引数の purchases は、呼び出し元（updateCountedInInventory）がトランザクション開始前に
// 取得した一覧であり、ロック取得までの間に他の実行によって処理済みになっている可能性がある
// （夜間バッチの二重起動、手動再実行との競合等）。そのため、ロック取得後に必ずDB上の
// 最新状態を再取得し、その時点でなお counted_in_inventory=false の行だけを対象にする
// （VPS管理レビューB07対応: 同じpending一覧を読んだ2つの実行が二重加算する不具合の修正）
export async function processPendingPurchasesForItem(
  tx: Prisma.TransactionClient,
  itemId: string,
  purchases: PendingPurchase[]
): Promise<number> {
  if (purchases.length === 0) return 0;
  await lockItemForAccumulation(tx, itemId);

  const candidateIds = purchases.map((p) => p.id);
  const stillPending = await tx.purchaseLog.findMany({
    where: { id: { in: candidateIds }, itemId, countedInInventory: false },
    select: { id: true, qty: true, householdId: true, purchasedAt: true, inventoryEffectiveAt: true },
    orderBy: [{ purchasedAt: 'asc' }, { createdAt: 'asc' }],
  });
  // 呼び出し元一覧の全件が既に他実行で処理済みだった場合、何もしない
  // （二重起動時の後続実行はここで早期終了する。B07対応）
  if (stillPending.length === 0) return 0;

  // 積み上げは counted 化より先に行う（後にすると、今回の購入自身を計算の起点に拾ってしまう）
  for (const purchase of stillPending) {
    const appliedStockQty = await accumulatePurchaseIntoStock(
      tx,
      itemId,
      purchase.householdId,
      purchase.qty,
      null,
      'purchase_accumulated_batch',
      purchase.inventoryEffectiveAt ?? purchase.purchasedAt
    );
    await tx.purchaseLog.update({
      where: { id: purchase.id },
      data: { countedInInventory: true, appliedStockQty },
    });
  }
  return stillPending.length;
}

// inventory_effective_at 到来分の counted_in_inventory を true 化する（夜間バッチ Step 1）。
// counted 化する購入は品目ごとに購入日の古い順で「直前の推定残数＋購入数」を積み上げ、
// 手動補正値として反映する（買い足しの累積）。これにより、確定時点ではまだ counted で
// なかった Gmail 取込購入（配送バッファ設定により未来日付になっていたもの）も、
// 実際に在庫へ反映されるこのタイミングで同様に積み上がる。
//
// 品目単位で1トランザクションに包む（processPendingPurchasesForItem）ため、ある品目の処理中に
// 失敗しても、その品目の購入は counted_in_inventory=false のまま残り、次回のバッチ実行が
// 自然に再試行対象とする（二重加算しない。VPS管理レビューB01/B02対応）。既に処理済みの
// 他品目の結果は別トランザクションのため影響を受けない
export async function updateCountedInInventory(householdId?: string): Promise<number> {
  const today = todayDateOnly();
  const pending = await prisma.purchaseLog.findMany({
    where: {
      ...(householdId ? { householdId } : {}),
      countedInInventory: false,
      inventoryEffectiveAt: { not: null, lte: today },
    },
    orderBy: [{ purchasedAt: 'asc' }, { createdAt: 'asc' }],
  });
  if (pending.length === 0) return 0;

  const byItem = new Map<string, typeof pending>();
  for (const p of pending) {
    const list = byItem.get(p.itemId) ?? [];
    list.push(p);
    byItem.set(p.itemId, list);
  }

  let count = 0;
  for (const [itemId, list] of byItem) {
    // 実際に処理された件数（二重起動等で他実行に処理済みだった分を除く）を積算する。
    // list.length をそのまま足すと、二重起動時に実処理を伴わない実行分まで
    // カウントしてしまう（B07対応）
    count += await prisma.$transaction((tx) => processPendingPurchasesForItem(tx, itemId, list));
  }
  return count;
}

// 全有効品目の在庫を再計算して snapshot を更新する
export async function recalculateAllStocks(householdId?: string): Promise<StockCalcResult[]> {
  const items = await prisma.item.findMany({
    where: { isActive: true, ...(householdId ? { householdId } : {}) },
    include: { runtimeState: true },
  });

  const results: StockCalcResult[] = [];
  for (const item of items) {
    const latestPurchase = await getLatestCountedPurchase(prisma, item.id);
    const calc = calculateStock(item, latestPurchase);
    await saveSnapshot(prisma, item.householdId, calc);
    results.push(calc);
  }
  return results;
}
