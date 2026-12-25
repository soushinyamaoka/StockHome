// Gmail 取込候補のインテイク処理
// GAS 版 GmailImportService の「保存以降」のロジックを移植:
//   - 重複排除（仕様書 Section 10.5 の3段階）
//   - mail_phase に応じた candidate_status / fulfillment_status の決定
//   - 発送メール受信時の ordered → shipped 昇格
//   - 品名部分一致による自動確定（1件一致時のみ）
//   - 候補確定時の purchase_log 反映（Section 11.3, 11.4）
import type { ImportOrderCandidate, Prisma, PurchaseLog } from '@prisma/client';
import { APP_CONFIG_KEYS, DEFAULTS, type BridgeCandidate } from '@stockhome/shared';
import { appLogger, ERROR_KINDS, LOG_EVENTS, safeErr } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { jstDateOnly } from '../utils/date';
import {
  refreshStockSnapshotForItem,
  todayDateOnly,
  accumulatePurchaseIntoStock,
  lockItemForAccumulation,
  adjustAccumulatedPurchaseQty,
  appliedStockQtyOf,
} from './stockCalc';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

// 確定・無視が済んだ候補の状態。これらは取込処理や二度目の確定で上書きしない
export const RESOLVED_CANDIDATE_STATUSES = ['confirmed', 'auto_confirmed', 'ignored'];

// 取込候補の数量換算（過大カウント防止ガード付き）。
// モデル: detected_qty=「セット数」, default_purchase_qty=「1セットの個数」→ qty = セット数 × 個数。
// パーサーが「24缶」等の個数をセット数として拾うと 24×24=576 のような過大値になるため、
// 1注文明細としてあり得ないセット数（MAX_PLAUSIBLE_SETS 超）は取り違えとみなし 1 セット扱いにする。
const MAX_PLAUSIBLE_SETS = 12;
export function resolvePurchaseQty(detectedQty: number | null, defaultPurchaseQty: number) {
  const unitsPerSet = Math.max(1, Math.round(defaultPurchaseQty));
  const rawSets = Math.max(1, Math.round(detectedQty ?? 1));
  const suspicious = rawSets > MAX_PLAUSIBLE_SETS;
  const sets = suspicious ? 1 : rawSets;
  return { qty: sets * unitsPerSet, sets, rawSets, unitsPerSet, suspicious };
}

// 検出価格が「1セットの単価」として信頼できるかを判定する。
// パーサーはセット数と金額を別々に拾うため、セット数が2以上のときは
// 検出金額が単価なのか明細小計なのかを区別できない（実データで確認済み）。
// 区別できない金額をそのまま単価として保存すると価格統計が狂うため、
// 数量ガードと同様に自動確定を保留して手動確認へ回す。
// qtySuspicious（セット数の取り違え）のときは、同じ解析から来た金額も同様に
// 当てにならないため、1セット扱いに丸めた結果だけを見て信頼してはいけない。
function resolvePriceReliability(
  detectedPrice: number | null,
  sets: number,
  qtySuspicious: boolean
) {
  if (detectedPrice == null) return { reliable: true as const, holdReason: null };
  if (qtySuspicious) {
    return {
      reliable: false as const,
      holdReason: `数量の解析が不確かなため、検出金額 ${detectedPrice} 円も単価として信頼できません`,
    };
  }
  if (sets > 1) {
    return {
      reliable: false as const,
      holdReason: `検出金額 ${detectedPrice} 円が単価か小計か判別できません（検出セット数 ${sets}）`,
    };
  }
  return { reliable: true as const, holdReason: null };
}

// 候補単体から価格の信頼性を判定する（品目に依存しない）。一覧表示・自動確定判定の
// 双方から使う
export function candidatePriceReliability(
  detectedQty: number | null,
  detectedPrice: number | null
) {
  const rawSets = Math.max(1, Math.round(detectedQty ?? 1));
  const suspicious = rawSets > MAX_PLAUSIBLE_SETS;
  const sets = suspicious ? 1 : rawSets;
  return resolvePriceReliability(detectedPrice, sets, suspicious);
}

// 過去の単価照合に使う直近件数。少なすぎると1件の外れ値に引きずられ、
// 多すぎると値上がり前の古い単価まで参照してしまうため3件とする
const PRICE_HISTORY_LOOKBACK = 3;

// 単価候補と参照値の許容誤差。sets>=2のとき「単価」と「単価×sets」は
// 理論上必ず2倍以上離れるため、25%の許容幅なら両仮説の範囲が重ならない
// （[0.75P, 1.25P] と [1.5P, 2.5P] は重複しない）
const PRICE_MATCH_TOLERANCE = 0.25;

// パーサーが「数量に関わらず単価そのもの」と明示したときに使うラベル。
// 該当しない・空文字列・未知の値はすべて「未確定」として扱う（安全側）
export const CERTAIN_UNIT_PRICE_SOURCES: ReadonlySet<string> = new Set(['本体価格']);

function isWithinTolerance(value: number, reference: number, tolerance: number): boolean {
  return Math.abs(value - reference) <= reference * tolerance;
}

// 品目の直近確定単価の中央値を返す。件数が0件ならnull。
// 平均ではなく中央値にするのは、一度きりのセール価格に引きずられないため
export async function getRecentUnitPriceMedian(itemId: string): Promise<number | null> {
  const recent = await prisma.purchaseLog.findMany({
    where: { itemId, price: { not: null } },
    orderBy: { purchasedAt: 'desc' },
    take: PRICE_HISTORY_LOOKBACK,
    select: { price: true },
  });
  if (recent.length === 0) return null;
  const sorted = recent.map((r) => r.price as number).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export interface CandidatePriceResolution {
  reliable: boolean;
  price: number | null;
  holdReason: string | null;
  resolvedBy: 'label' | 'single_set' | 'history' | null;
}

// 品目が確定した時点での単価/小計の3層判定（層1〜3）。
// candidatePriceReliability（品目非依存・一覧表示用）とは別物であり、
// 対象品目が既に確定している経路（自動確定・手動確定）からだけ呼ぶこと
export async function resolveCandidatePriceForItem(
  candidate: { detectedPrice: number | null; priceSource: string | null },
  sets: number,
  qtySuspicious: boolean,
  itemId: string,
  options?: { referencePriceOverride?: number | null }
): Promise<CandidatePriceResolution> {
  if (candidate.detectedPrice == null) {
    return { reliable: true, price: null, holdReason: null, resolvedBy: null };
  }
  if (qtySuspicious) {
    return {
      reliable: false,
      price: null,
      holdReason: `数量の解析が不確かなため、検出金額 ${candidate.detectedPrice} 円も単価として信頼できません`,
      resolvedBy: null,
    };
  }

  // 層1: パーサーが単価と明示
  if (candidate.priceSource && CERTAIN_UNIT_PRICE_SOURCES.has(candidate.priceSource)) {
    return { reliable: true, price: candidate.detectedPrice, holdReason: null, resolvedBy: 'label' };
  }

  // 層2: 数量1なら単価/小計の曖昧さが無い（既存動作と同じ結論）
  if (sets === 1) {
    return { reliable: true, price: candidate.detectedPrice, holdReason: null, resolvedBy: 'single_set' };
  }

  // 層3: 当該品目の過去確定単価と照合する
  const referencePrice =
    options && Object.prototype.hasOwnProperty.call(options, 'referencePriceOverride')
      ? (options.referencePriceOverride ?? null)
      : await getRecentUnitPriceMedian(itemId);
  if (referencePrice != null) {
    const asUnitPrice = isWithinTolerance(candidate.detectedPrice, referencePrice, PRICE_MATCH_TOLERANCE);
    const asSubtotal = isWithinTolerance(candidate.detectedPrice, referencePrice * sets, PRICE_MATCH_TOLERANCE);
    // どちらか一方だけに一致したときだけ採用する。両方一致・どちらも不一致なら
    // 判別不能として保留する（安全側に倒す）
    if (asUnitPrice && !asSubtotal) {
      return { reliable: true, price: candidate.detectedPrice, holdReason: null, resolvedBy: 'history' };
    }
    if (asSubtotal && !asUnitPrice) {
      return {
        reliable: true,
        price: candidate.detectedPrice / sets,
        holdReason: null,
        resolvedBy: 'history',
      };
    }
  }

  return {
    reliable: false,
    price: null,
    holdReason: `検出金額 ${candidate.detectedPrice} 円が単価か小計か判別できません（検出セット数 ${sets}）`,
    resolvedBy: null,
  };
}

async function getDeliveryBufferDays(householdId: string): Promise<number> {
  const config = await prisma.appConfig.findUnique({
    where: {
      householdId_key: { householdId, key: APP_CONFIG_KEYS.DELIVERY_BUFFER_DAYS },
    },
  });
  const n = config ? parseInt(config.value, 10) : NaN;
  return Number.isNaN(n) ? DEFAULTS.DELIVERY_BUFFER_DAYS : n;
}

// 候補から purchase_log を作成する（GAS createPurchaseLogFromImportCandidate 相当）
// - qty は detected_qty(セット数) × default_purchase_qty(個数) に換算
// - inventory_effective_at = メール日付 + 配送バッファ日数
// - 候補の確定済みへの更新も同じトランザクションで行い、二度押しや途中失敗による
//   二重登録を防ぐ。他の処理が先に確定・無視していた場合や、引数の候補を読み取った後に
//   発送メール等で購入の元になる内容が変わっていた場合は 409 を投げる
export async function createPurchaseLogFromCandidate(
  candidate: ImportOrderCandidate,
  matchedItemId: string,
  confirmedByUserId: string | null,
  sourceType: 'gmail_auto' | 'gmail_auto_confirmed',
  priceOverride?: number | null,
  parseResult?: string
): Promise<{ purchase: PurchaseLog; candidate: ImportOrderCandidate }> {
  const item = await prisma.item.findFirst({
    where: { id: matchedItemId, householdId: candidate.householdId, isActive: true },
  });
  if (!item) {
    throw Object.assign(new Error('品目が見つからないか削除済みです'), { statusCode: 404 });
  }

  const { qty, sets, suspicious, rawSets, unitsPerSet } = resolvePurchaseQty(
    candidate.detectedQty,
    item.defaultPurchaseQty
  );
  const priceCheck =
    priceOverride !== undefined
      ? null
      : await resolveCandidatePriceForItem(candidate, sets, suspicious, matchedItemId);
  // 明示的に単価が渡されたらそれを最優先。渡されず信頼できない検出金額しか無い場合は、
  // 誤った単価を残さないため保存しない（price 未入力として扱う）
  const price =
    priceOverride !== undefined
      ? priceOverride
      : priceCheck!.reliable
        ? priceCheck!.price
        : null;

  const bufferDays = await getDeliveryBufferDays(candidate.householdId);
  const mailDate = jstDateOnly(candidate.mailDate);
  const inventoryEffectiveAt = new Date(mailDate.getTime() + bufferDays * MS_PER_DAY);
  const counted = inventoryEffectiveAt <= todayDateOnly();

  const baseNote = `自動取込: ${candidate.itemNameRaw ?? ''}`;
  const noteBase = suspicious
    ? `${baseNote}（数量要確認: 検出${rawSets}×${unitsPerSet}→1セット扱い）`
    : baseNote;
  const priceNote =
    priceOverride !== undefined
      ? priceOverride !== null
        ? `／単価: 手動入力 ${priceOverride}円（検出 ${candidate.detectedPrice ?? 'なし'}円）`
        : ''
      : !priceCheck!.reliable
        ? `／単価: 未保存（${priceCheck!.holdReason}）`
        : '';
  const note = `${noteBase}${priceNote}`;

  const user = confirmedByUserId
    ? await prisma.user.findUnique({ where: { id: confirmedByUserId } })
    : null;

  // 購入行の作成と積み上げ書き込みを同一トランザクションに包む（VPS管理レビューB01対応）。
  // どちらかが失敗すれば両方ロールバックされ、「counted な購入だけが残り積み上げが
  // 書き込まれない」不整合を防ぐ。積み上げ側は品目行をロックしてから読み書きするため、
  // 同時に走る手動購入・夜間バッチとも競合しない。
  // 積み上げは必ず購入行の作成より先に行うこと（後にすると、積み上げの残数計算が
  // 今作成したばかりの購入自身を「直前の購入」として拾ってしまい二重加算になる）
  const result = await prisma.$transaction(async (tx) => {
    // ロック順序は unconfirmImportCandidate と同じ（候補行 → 品目行 → 購入行）
    await lockCandidateForUpdate(tx, candidate.id);
    const current = await tx.importOrderCandidate.findUnique({
      where: { id: candidate.id },
    });
    if (!current || RESOLVED_CANDIDATE_STATUSES.includes(current.candidateStatus)) {
      throw Object.assign(new Error('この候補は既に確定済みか無視済みです'), { statusCode: 409 });
    }
    // 数量・単価・日付はロック取得前に candidate から計算しているため、その後に
    // 内容が変わっていたら古い値で登録せずに中止する
    if (
      current.detectedQty !== candidate.detectedQty ||
      current.detectedPrice !== candidate.detectedPrice ||
      current.priceSource !== candidate.priceSource ||
      current.fulfillmentStatus !== candidate.fulfillmentStatus ||
      current.mailDate.getTime() !== candidate.mailDate.getTime()
    ) {
      throw Object.assign(
        new Error('この候補は新しいメールで更新されました。一覧を更新して、もう一度確定してください'),
        { statusCode: 409 }
      );
    }

    let appliedStockQty: number | null = null;
    if (counted) {
      // 買い足し累積: 「直前の推定残数＋今回の購入数」を手動補正値として積み上げる
      appliedStockQty = await accumulatePurchaseIntoStock(
        tx,
        matchedItemId,
        candidate.householdId,
        qty,
        confirmedByUserId,
        'purchase_accumulated_gmail',
        inventoryEffectiveAt
      );
    }

    const purchase = await tx.purchaseLog.create({
      data: {
        householdId: candidate.householdId,
        itemId: matchedItemId,
        purchasedAt: mailDate,
        qty,
        price,
        source: 'gmail',
        sourceType,
        externalVendor: candidate.vendor,
        externalOrderId: candidate.orderId,
        importCandidateId: candidate.id,
        purchasedByUserId: confirmedByUserId,
        purchasedByUserName: user?.name ?? null,
        note,
        fulfillmentStatus: candidate.fulfillmentStatus ?? 'shipped',
        shippedAt: mailDate,
        inventoryEffectiveAt,
        countedInInventory: counted,
        appliedStockQty,
      },
    });
    const updated = await tx.importOrderCandidate.update({
      where: { id: candidate.id },
      data: {
        candidateStatus: sourceType === 'gmail_auto' ? 'confirmed' : 'auto_confirmed',
        matchedItemId,
        ...(parseResult !== undefined ? { parseResult } : {}),
      },
    });
    return { purchase, candidate: updated };
  });

  if (counted) {
    await refreshStockSnapshotForItem(matchedItemId);
  }
  return result;
}

// import_order_candidatesの1行を直列化するロック（S008-B02対応）。
// 同一候補への同時取消（二重クリック等）で、片方が購入削除後にもう片方が
// 同じ購入行を削除しようとして失敗する、または二重に取消処理が走ることを防ぐ
async function lockCandidateForUpdate(
  tx: Prisma.TransactionClient,
  candidateId: string
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM import_order_candidates WHERE id = ${candidateId} FOR UPDATE`;
}

// 候補確定の取り消し（GAS版には無い新機能。所見B-3対応）。
// 購入履歴削除・積み上げ差し戻し・候補ステータス更新・snapshot再計算を
// すべて同一transaction内で行う（S008-B02対応: 部分適用・同時取消の二重処理を防ぐ）。
// トランザクション内で候補をロック・再取得して状態を再確認するため、同時に2回
// 呼ばれても一方だけが取消を実行し、もう一方はnullを返す（呼び出し元は409として扱う）。
// 対象のpurchase_logが既に手動削除済み等で見つからない場合は、ステータスの
// 差し戻しのみ行う（エラーにはしない）
export async function unconfirmImportCandidate(
  candidateId: string,
  householdId: string
): Promise<{ candidate: ImportOrderCandidate; reversedPurchaseId: string | null } | null> {
  return prisma.$transaction(async (tx) => {
    await lockCandidateForUpdate(tx, candidateId);

    const candidate = await tx.importOrderCandidate.findFirst({
      where: { id: candidateId, householdId },
    });
    if (!candidate) return null;
    if (candidate.candidateStatus !== 'confirmed' && candidate.candidateStatus !== 'auto_confirmed') {
      return null;
    }

    const lookupIds = [candidate.id, ...(candidate.legacyId ? [candidate.legacyId] : [])];
    const linkedPurchase = await tx.purchaseLog.findFirst({
      where: { importCandidateId: { in: lookupIds } },
    });

    let reversedPurchaseId: string | null = null;
    if (linkedPurchase) {
      // purchases.tsのPATCH/DELETEと同じ順序（品目行ロック→購入行再取得）で
      // 直列化し、lock順序不一致によるdeadlockと、旧数量での補正不整合を防ぐ
      // （VPS管理レビュー対応、notice 20260918-STOCKHOME-009）
      await lockItemForAccumulation(tx, linkedPurchase.itemId);

      const currentPurchase = await tx.purchaseLog.findFirst({
        where: { id: linkedPurchase.id, householdId },
      });

      if (currentPurchase) {
        await tx.purchaseLog.delete({ where: { id: currentPurchase.id } });
        if (currentPurchase.countedInInventory) {
          await adjustAccumulatedPurchaseQty(tx, currentPurchase.itemId, -appliedStockQtyOf(currentPurchase));
        }
        await refreshStockSnapshotForItem(currentPurchase.itemId, tx);
        reversedPurchaseId = currentPurchase.id;
      }
    }

    const updated = await tx.importOrderCandidate.update({
      where: { id: candidate.id },
      data: { candidateStatus: 'detected', matchedItemId: null },
    });

    return { candidate: updated, reversedPurchaseId };
  });
}

// 商品名/品名の正規化（小文字化・連続空白の圧縮・前後空白除去）
function normalizeName(raw: string | null): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim().toLowerCase();
}

// 品名部分一致でアクティブ品目を検索（GAS findItemsByPartialMatch 相当）
async function findItemsByPartialMatch(householdId: string, rawName: string | null) {
  const normalized = normalizeName(rawName);
  if (normalized.length < 2) return [];

  const items = await prisma.item.findMany({
    where: { householdId, isActive: true },
  });
  return items.filter((item) => {
    const name = item.itemName.toLowerCase();
    return normalized.includes(name) || name.includes(normalized);
  });
}

// 学習型マッピング: 過去にユーザーが（手動 or 自動で）同じ商品名を紐付けた品目を引く。
// 部分一致は語順や表記の差に弱い（例: 在庫「アサヒ ドライゼロ」 vs メール「ドライゼロ アサヒ」）ため、
// 一度確定した item_name_raw → matched_item の対応を household 単位の学習として再利用する。
// 家族で共有される知識なので vendor 非依存。アクティブ品目のみ、曖昧（複数品目）なら null。
async function findLearnedItemMapping(householdId: string, itemNameRaw: string | null) {
  const key = normalizeName(itemNameRaw);
  if (key.length < 2) return null;

  const priors = await prisma.importOrderCandidate.findMany({
    where: {
      householdId,
      candidateStatus: { in: ['confirmed', 'auto_confirmed'] },
      matchedItemId: { not: null },
    },
    select: { itemNameRaw: true, matchedItemId: true },
  });

  const ids = new Set(
    priors.filter((p) => normalizeName(p.itemNameRaw) === key).map((p) => p.matchedItemId!)
  );
  if (ids.size === 0) return null;

  const items = await prisma.item.findMany({
    where: { id: { in: [...ids] }, householdId, isActive: true },
  });
  // 同じ商品名が複数のアクティブ品目に割れている場合は曖昧として自動反映しない（誤反映防止）
  return items.length === 1 ? items[0] : null;
}

// 候補の自動確定を試みる（新規取込・ordered→shipped 昇格の両方から呼ぶ）。
//   対象品目決定: ①学習型マッピング → ②品名の部分一致1件
//   数量が不審（セット数取り違えの疑い）なら自動反映せず手動確認に回す
async function tryAutoConfirmCandidate(
  candidate: ImportOrderCandidate,
  importedByEmail: string | null | undefined,
  result: IntakeResult
) {
  if (RESOLVED_CANDIDATE_STATUSES.includes(candidate.candidateStatus)) return;

  let target = await findLearnedItemMapping(candidate.householdId, candidate.itemNameRaw);
  let note = '自動確定（学習: 過去の紐付けと一致）';
  let multiSkip: string | null = null;
  if (!target) {
    const matches = await findItemsByPartialMatch(candidate.householdId, candidate.itemNameRaw);
    if (matches.length === 1) {
      target = matches[0];
      note = '自動確定（部分一致1件）';
    } else if (matches.length > 1) {
      multiSkip = `自動確定スキップ: 複数一致 (${matches.map((m) => m.itemName).join(', ')})`;
    }
  }

  if (target) {
    // 数量が不審なら自動反映せず手動確認へ（過大カウント防止）
    const { suspicious, rawSets, sets } = resolvePurchaseQty(candidate.detectedQty, target.defaultPurchaseQty);
    if (suspicious) {
      await prisma.importOrderCandidate.update({
        where: { id: candidate.id },
        data: { parseResult: `自動確定保留: 数量要確認（検出セット数 ${rawSets}）。手動で確認してください` },
      });
      return;
    }
    // 検出金額が単価か小計か判別できない場合も手動確認へ（誤った単価の保存防止）
    // ここに来る時点で suspicious は false（直前の数量ガードで return 済み）
    const priceCheck = await resolveCandidatePriceForItem(candidate, sets, suspicious, target.id);
    if (!priceCheck.reliable) {
      await prisma.importOrderCandidate.update({
        where: { id: candidate.id },
        data: {
          parseResult: `自動確定保留: 単価要確認。${priceCheck.holdReason}。手動で1セットの単価を確認してください`,
        },
      });
      return;
    }
    const confirmedUser = importedByEmail
      ? await prisma.user.findUnique({ where: { email: importedByEmail } })
      : null;
    try {
      await createPurchaseLogFromCandidate(
        candidate,
        target.id,
        confirmedUser?.id ?? null,
        'gmail_auto_confirmed',
        undefined,
        note
      );
    } catch (e) {
      // 直前に利用者が確定・無視した場合は、利用者の操作を優先する。別の取込で内容が
      // 更新された場合は、更新した側の処理が新しい内容で自動確定を試みる
      if ((e as { statusCode?: number }).statusCode === 409) return;
      throw e;
    }
    result.autoConfirmed++;
  } else if (multiSkip) {
    await prisma.importOrderCandidate.update({
      where: { id: candidate.id },
      data: { parseResult: multiSkip },
    });
  }
}

export interface IntakeResult {
  received: number;
  saved: number;
  duplicates: number;
  upgraded: number;
  autoConfirmed: number;
  errors: number;
}

// GAS ブリッジから届いた候補バッチを処理する
export async function processBridgeCandidates(
  candidates: BridgeCandidate[]
): Promise<IntakeResult> {
  const result: IntakeResult = {
    received: candidates.length,
    saved: 0,
    duplicates: 0,
    upgraded: 0,
    autoConfirmed: 0,
    errors: 0,
  };

  for (const [candidateIndex, c] of candidates.entries()) {
    try {
      await processSingleCandidate(c, result);
    } catch (e) {
      result.errors++;
      appLogger.warn({
        event: LOG_EVENTS.CANDIDATE_INTAKE_FAILED,
        candidate_index: candidateIndex,
        error_kind: ERROR_KINDS.INTERNAL,
        err: safeErr(e),
      });
    }
  }
  return result;
}

// フォールバック: 最初の household（単一家庭運用前提。CLAUDE.md参照）。
// household が2件以上存在する状態でこのフォールバックが発動した場合は、
// 単一家庭前提が崩れている可能性が高いため警告ログを出す（所見C-6対応）。
export async function resolveHouseholdId(importedByEmail: string | undefined): Promise<string | null> {
  if (importedByEmail) {
    const user = await prisma.user.findUnique({
      where: { email: importedByEmail },
      include: { memberships: { orderBy: { createdAt: 'asc' }, take: 1 } },
    });
    if (user?.memberships[0]) return user.memberships[0].householdId;
  }
  const households = await prisma.household.findMany({
    orderBy: { createdAt: 'asc' },
    take: 2,
  });
  if (households.length > 1) {
    appLogger.warn({
      event: LOG_EVENTS.HOUSEHOLD_RESOLUTION_FALLBACK,
      reason: importedByEmail ? 'email_not_matched' : 'email_missing',
    });
  }
  return households[0]?.id ?? null;
}

async function processSingleCandidate(c: BridgeCandidate, result: IntakeResult) {
  // 重複排除 1: mail_message_id + item_name_raw
  // （複数商品を含む1通のメールは商品ごとに候補が来るため、message_id 単独では判定しない）
  const byMessageId = await prisma.importOrderCandidate.findFirst({
    where: { mailMessageId: c.mailMessageId, itemNameRaw: c.itemNameRaw ?? null },
  });
  if (byMessageId) {
    result.duplicates++;
    return;
  }

  const householdId = await resolveHouseholdId(c.importedByEmail);
  if (!householdId) {
    throw new Error('household が見つかりません');
  }

  // 重複排除/昇格 2: vendor + order_id + item_name_raw が一致する既存候補がある場合
  //   - 確定/無視済み → 真の重複（スキップ）
  //   - 発送メールで既存が未発送(detected/ordered) → 同じ行を shipped に昇格して再評価
  //     （新規行を作らない。これにより「注文→発送」の重複行や二重反映を防ぐ）
  //   - それ以外（同状態の再送など）→ 重複スキップ
  if (c.orderId && c.itemNameRaw) {
    const existing = await prisma.importOrderCandidate.findFirst({
      where: { householdId, vendor: c.vendor, orderId: c.orderId, itemNameRaw: c.itemNameRaw },
    });
    if (existing) {
      if (c.mailPhase === 'shipped') {
        // 読み取り後に利用者が確定・無視した候補を shipped へ巻き戻さないよう、条件付きで更新する
        const upgrade = await prisma.importOrderCandidate.updateMany({
          where: {
            id: existing.id,
            candidateStatus: { notIn: [...RESOLVED_CANDIDATE_STATUSES, 'shipped'] },
          },
          data: {
            candidateStatus: 'shipped',
            fulfillmentStatus: 'shipped',
            mailPhase: 'shipped',
            mailMessageId: c.mailMessageId,
            mailDate: new Date(c.mailDate),
            detectedQty: c.detectedQty ?? existing.detectedQty,
            detectedPrice: c.detectedPrice ?? existing.detectedPrice,
            priceSource: c.priceSource ?? existing.priceSource,
          },
        });
        if (upgrade.count > 0) {
          const upgraded = await prisma.importOrderCandidate.findUniqueOrThrow({
            where: { id: existing.id },
          });
          result.upgraded++;
          await tryAutoConfirmCandidate(upgraded, c.importedByEmail, result);
          return;
        }
      }
      result.duplicates++;
      return;
    }
  }

  const mailDate = new Date(c.mailDate);

  // 重複排除 3: vendor + imported_by_email + mail_date(JSTの日付) + raw_subject + item_name_raw
  // （order_id が取れないメールのフォールバック。商品名を含めないと、1通に複数商品が
  //   あるメールの2品目以降を重複と誤判定して捨ててしまう）
  if (!c.orderId && c.rawSubject) {
    // jstDateOnly は JST の日付を UTC 0時で返すため、JST 0時の時刻へ直す
    const dayStart = new Date(jstDateOnly(mailDate).getTime() - JST_OFFSET_MS);
    const dayEnd = new Date(dayStart.getTime() + MS_PER_DAY);
    const dup = await prisma.importOrderCandidate.findFirst({
      where: {
        vendor: c.vendor,
        importedByEmail: c.importedByEmail ?? null,
        rawSubject: c.rawSubject.substring(0, 300),
        itemNameRaw: c.itemNameRaw ?? null,
        mailDate: { gte: dayStart, lt: dayEnd },
      },
    });
    if (dup) {
      result.duplicates++;
      return;
    }
  }

  // candidate_status / fulfillment_status の決定（Section 10.6）
  const candidateStatus =
    c.mailPhase === 'ordered' ? 'ordered' : c.mailPhase === 'shipped' ? 'shipped' : 'detected';
  const fulfillmentStatus = c.mailPhase === 'shipped' ? 'shipped' : 'ordered';

  const groupKey = `${c.vendor}|${c.orderId || c.mailMessageId}|${c.itemNameRaw || ''}`;

  const saved = await prisma.importOrderCandidate.create({
    data: {
      householdId,
      vendor: c.vendor,
      mailMessageId: c.mailMessageId,
      gmailThreadId: c.gmailThreadId ?? null,
      importedByEmail: c.importedByEmail ?? null,
      mailDate,
      orderId: c.orderId ?? null,
      mailType: c.mailType,
      mailPhase: c.mailPhase,
      fulfillmentStatus,
      candidateGroupKey: groupKey,
      itemNameRaw: c.itemNameRaw ?? null,
      detectedQty: c.detectedQty ?? 1,
      detectedPrice: c.detectedPrice ?? null,
      priceSource: c.priceSource ?? null,
      candidateStatus,
      rawSubject: c.rawSubject?.substring(0, 300) ?? null,
      rawSnippet: c.rawSnippet?.substring(0, 200) ?? null,
      parseResult: c.parseResult ?? null,
    },
  });
  result.saved++;

  // 自動確定を試みる（学習型マッピング → 部分一致1件、数量ガード込み）
  await tryAutoConfirmCandidate(saved, c.importedByEmail, result);
}
