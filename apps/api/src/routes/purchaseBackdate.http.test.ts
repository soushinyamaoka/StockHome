// 過去の日付で購入を登録したときの在庫計算テスト。ローカルPostgresに対して実行する。
// 品目はすべて「1単位を10日で消費」。
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import authPlugin from '../plugins/auth';
import purchaseRoutes from './purchases';
import { prisma } from '../lib/prisma';
import { createPurchaseLogFromCandidate, unconfirmImportCandidate } from '../services/candidateIntake';
import { refreshStockSnapshotForItem, todayDateOnly, updateCountedInInventory } from '../services/stockCalc';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const dayAgo = (n: number) => new Date(todayDateOnly().getTime() - n * MS_PER_DAY);
let counter = 0;

async function createScope() {
  const tag = `${Date.now()}-${++counter}`;
  const household = await prisma.household.create({ data: { name: `backdate-${tag}` } });
  const user = await prisma.user.create({
    data: { email: `backdate-${tag}@example.invalid`, name: 'test', passwordHash: 'x' },
  });
  await prisma.householdMember.create({
    data: { householdId: household.id, userId: user.id, role: 'admin' },
  });
  const item = await prisma.item.create({
    data: {
      householdId: household.id,
      itemName: `item-${tag}`,
      daysPerUnit: 10,
      defaultPurchaseQty: 1,
      runtimeState: { create: { householdId: household.id } },
    },
  });
  const app = Fastify();
  await app.register(authPlugin);
  await app.register(async (instance) => {
    instance.addHook('preHandler', instance.authenticate);
    await instance.register(purchaseRoutes, { prefix: '/api' });
  });
  await app.ready();
  const headers = { authorization: `Bearer ${app.jwt.sign({ userId: user.id })}` };

  return {
    tag,
    householdId: household.id,
    itemId: item.id,
    // n日前に「在庫のなおし」で数えた状態を作る
    countedAt: async (daysAgo: number, qty: number) => {
      const at = new Date(Date.now() - daysAgo * MS_PER_DAY);
      await prisma.itemRuntimeState.update({
        where: { itemId: item.id },
        data: { manualOverrideQty: qty, manualOverrideAt: at, manualOverrideReason: 'counted_actual_stock' },
      });
      await prisma.stockCorrectionLog.create({
        data: {
          householdId: household.id, itemId: item.id, correctedAt: at, createdAt: at,
          correctedQty: qty, correctionReason: 'counted_actual_stock',
        },
      });
    },
    // 新方式の導入前に登録された購入（stock_counted_at・基準なし）を作る。残数は旧方式で積み上げた値
    legacyBuy: async (daysAgo: number, qty: number): Promise<string> => {
      const purchase = await prisma.purchaseLog.create({
        data: {
          householdId: household.id, itemId: item.id, purchasedAt: dayAgo(daysAgo), qty,
          inventoryEffectiveAt: dayAgo(daysAgo), countedInInventory: true,
        },
      });
      await prisma.itemRuntimeState.update({
        where: { itemId: item.id },
        data: {
          manualOverrideQty: qty,
          manualOverrideAt: new Date(Date.now() - daysAgo * MS_PER_DAY - 1000),
          manualOverrideReason: 'purchase_accumulated',
        },
      });
      return purchase.id;
    },
    buy: async (daysAgo: number, qty: number): Promise<string> => {
      const res = await app.inject({
        method: 'POST', url: '/api/purchases', headers,
        payload: { itemId: item.id, purchasedAt: dayAgo(daysAgo).toISOString().slice(0, 10), qty },
      });
      assert.equal(res.statusCode, 201);
      return res.json().purchase.id;
    },
    edit: async (id: string, qty: number) => {
      const res = await app.inject({ method: 'PATCH', url: `/api/purchases/${id}`, headers, payload: { qty } });
      assert.equal(res.statusCode, 200);
    },
    remove: async (id: string) => {
      const res = await app.inject({ method: 'DELETE', url: `/api/purchases/${id}`, headers });
      assert.equal(res.statusCode, 200);
    },
    remaining: async () =>
      (await prisma.stockSnapshot.findUniqueOrThrow({ where: { itemId: item.id } })).estimatedRemainingQty,
    cleanup: async () => {
      await app.close();
      await prisma.household.delete({ where: { id: household.id } });
      await prisma.user.delete({ where: { id: user.id } });
    },
  };
}

type Scope = Awaited<ReturnType<typeof createScope>>;
function scenario(name: string, run: (s: Scope) => Promise<void>) {
  test(name, async () => {
    const s = await createScope();
    try {
      await run(s);
    } finally {
      await s.cleanup();
    }
  });
}

scenario('初めての購入を5日前の日付で登録すると、5日分の消費を引く', async (s) => {
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 0.5);
});

scenario('使い切っているはずの昔の購入だけなら、残数は0になる', async (s) => {
  await s.buy(20, 1);
  assert.equal(await s.remaining(), 0);
});

scenario('在庫が切れたあとの過去の購入は、購入日からの消費を引く', async (s) => {
  await s.countedAt(40, 2); // 20日前に切れている
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 0.5);
});

scenario('在庫が切れていなければ、過去の購入は全量を足す', async (s) => {
  await s.countedAt(10, 5);
  await s.buy(5, 2);
  assert.equal(await s.remaining(), 6);
});

scenario('今日の購入は全量を足す', async (s) => {
  await s.countedAt(40, 2);
  await s.buy(0, 3);
  assert.equal(await s.remaining(), 3);
});

scenario('過去の購入を続けて登録しても、登録の順番によらず同じ残数になる', async (s) => {
  await s.buy(60, 1);
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 0.5);
  const other = await createScope();
  try {
    await other.buy(5, 1);
    await other.buy(60, 1);
    assert.equal(await other.remaining(), 0.5);
  } finally {
    await other.cleanup();
  }
});

scenario('数えなおした日より前の購入を後から登録したときは、従来どおり全量を足す', async (s) => {
  await s.countedAt(1, 3);
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 3.9);
});

scenario('過去の購入の登録を取り消すと、登録前の残数へ戻る', async (s) => {
  const recent = await s.buy(5, 1);
  const old = await s.buy(60, 1);
  await s.remove(old);
  assert.equal(await s.remaining(), 0.5);
  await s.remove(recent);
  assert.equal(await s.remaining(), 0);
});

scenario('過去の購入の数量を直すと、消費済みの分を除いて反映する', async (s) => {
  await s.countedAt(40, 2);
  const id = await s.buy(5, 1);
  await s.edit(id, 3);
  assert.equal(await s.remaining(), 2.5);
  await s.remove(id);
  assert.equal(await s.remaining(), 0);
});

scenario('休止中の品目は、休止した日より後の購入から消費を引かない', async (s) => {
  await s.countedAt(40, 2);
  await prisma.item.update({
    where: { id: s.itemId },
    data: { consumptionPausedAt: new Date(Date.now() - 10 * MS_PER_DAY) },
  });
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 1);
});

scenario('5日前のメールの取込候補を今日確定すると、5日分の消費を引く', async (s) => {
  const candidate = await prisma.importOrderCandidate.create({
    data: {
      householdId: s.householdId, vendor: 'amazon', mailMessageId: `backdate-${s.tag}`,
      mailDate: new Date(Date.now() - 5 * MS_PER_DAY), mailType: 'order_confirm', mailPhase: 'shipped',
      itemNameRaw: 'x', detectedQty: 1, candidateStatus: 'shipped',
    },
  });
  await createPurchaseLogFromCandidate(candidate, s.itemId, null, 'gmail_auto');
  assert.equal(await s.remaining(), 0.5);
});

scenario('夜間バッチが遅れて反映した購入は、反映予定日からの消費を引く', async (s) => {
  for (const daysAgo of [60, 5]) {
    await prisma.purchaseLog.create({
      data: {
        householdId: s.householdId, itemId: s.itemId, purchasedAt: dayAgo(daysAgo), qty: 1,
        source: 'gmail', sourceType: 'gmail_auto', fulfillmentStatus: 'shipped',
        inventoryEffectiveAt: dayAgo(daysAgo), countedInInventory: false,
      },
    });
  }
  assert.equal(await updateCountedInInventory(s.householdId), 2);
  const state = await prisma.itemRuntimeState.findUniqueOrThrow({ where: { itemId: s.itemId } });
  assert.equal(state.manualOverrideQty, 0.5);
});

// --- 消費期間が重なる購入の取り消し・訂正（SH031-B01） ---

scenario('10日前と5日前の購入のうち、10日前を取り消すと0.5個になる（SH031-B01）', async (s) => {
  const old = await s.buy(10, 1);
  assert.equal(await s.remaining(), 0);
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 1);
  await s.remove(old);
  assert.equal(await s.remaining(), 0.5);
});

scenario('20日前の購入数量を減らすと、5日前の購入が消費を引き受け直す（SH031-B01）', async (s) => {
  const old = await s.buy(20, 2);
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 1);
  await s.edit(old, 1); // 10日前に切れ、5日前の1個から5日分を消費
  assert.equal(await s.remaining(), 0.5);
  await s.edit(old, 2);
  assert.equal(await s.remaining(), 1);
});

scenario('取込候補の確定を取り消しても、重なっていた消費を計算し直す（SH031-B01）', async (s) => {
  const candidate = await prisma.importOrderCandidate.create({
    data: {
      householdId: s.householdId, vendor: 'amazon', mailMessageId: `overlap-${s.tag}`,
      mailDate: new Date(Date.now() - 10 * MS_PER_DAY), mailType: 'order_confirm', mailPhase: 'shipped',
      itemNameRaw: 'x', detectedQty: 1, candidateStatus: 'shipped',
    },
  });
  await createPurchaseLogFromCandidate(candidate, s.itemId, null, 'gmail_auto');
  await s.buy(5, 1);
  assert.equal(await s.remaining(), 1);
  assert.ok(await unconfirmImportCandidate(candidate.id, s.householdId));
  assert.equal(await s.remaining(), 0.5);
});

scenario('夜間バッチで反映した購入を取り消しても、重なっていた消費を計算し直す（SH031-B01）', async (s) => {
  const ids: string[] = [];
  for (const daysAgo of [10, 5]) {
    const p = await prisma.purchaseLog.create({
      data: {
        householdId: s.householdId, itemId: s.itemId, purchasedAt: dayAgo(daysAgo), qty: 1,
        fulfillmentStatus: 'shipped', inventoryEffectiveAt: dayAgo(daysAgo), countedInInventory: false,
      },
    });
    ids.push(p.id);
  }
  await updateCountedInInventory(s.householdId);
  await s.remove(ids[0]);
  assert.equal(await s.remaining(), 0.5);
});

scenario('数えなおしたあとの購入だけを計算し直し、数える前の購入の取り消しでは残数を変えない', async (s) => {
  const before = await s.buy(10, 1);
  await s.countedAt(0, 4);
  const after = await s.buy(0, 2);
  assert.equal(await s.remaining(), 6);
  await s.remove(after);
  assert.equal(await s.remaining(), 4);
  await s.countedAt(0, 4);
  await s.remove(before);
  assert.equal(await s.remaining(), 4);
});

scenario('消費ペースを変えたあとの登録と取り消しで、登録前の残数へ戻る', async (s) => {
  await s.buy(20, 3);
  await prisma.item.update({ where: { id: s.itemId }, data: { daysPerUnit: 5 } });
  await s.buy(0, 1);
  const base = await s.remaining();
  const id = await s.buy(3, 1);
  await s.remove(id);
  assert.equal(await s.remaining(), base);
});

scenario('列が追加される前に登録された購入も取り消せる（従来どおり数量分を引く）', async (s) => {
  const old = await prisma.purchaseLog.create({
    data: {
      householdId: s.householdId, itemId: s.itemId, purchasedAt: dayAgo(0), qty: 2,
      inventoryEffectiveAt: dayAgo(0), countedInInventory: true,
    },
  });
  await prisma.itemRuntimeState.update({
    where: { itemId: s.itemId },
    data: { manualOverrideQty: 5, manualOverrideAt: new Date(Date.now() - 1000), manualOverrideReason: 'purchase_accumulated' },
  });
  await s.buy(0, 1);
  assert.equal(await s.remaining(), 6);
  await s.remove(old.id);
  assert.equal(await s.remaining(), 4);
});

// 登録・訂正・取り消しをどの順で行っても、最後に残った購入だけを登録した場合と同じ残数になる
scenario('総当たり: 操作の順番によらず、残った購入から計算した残数と一致する', async (s) => {
  // 正解は実装と別の方法（1日ずつ消費を進める）で求める。10日で1個 = 1日0.1個
  const expected = (start: { day: number; qty: number } | null, list: { day: number; qty: number }[]) => {
    let tenths = 0;
    for (let day = 60; day >= 0; day--) {
      if (start?.day === day) tenths = start.qty * 10;
      for (const p of list) if (Math.min(p.day, start?.day ?? 60) === day) tenths += p.qty * 10;
      if (day > 0 && (!start || day <= start.day)) tenths = Math.max(0, tenths - 1);
    }
    return tenths / 10;
  };
  let seed = 20261225;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  for (let round = 0; round < 45; round++) {
    const t = await createScope();
    try {
      // 在庫なしから / 数えた値から / 新方式の導入前の購入から、の3通りで始める
      const start = round % 3 === 1 ? { day: 5 + rand(30), qty: rand(4) } : null;
      if (start) await t.countedAt(start.day, start.qty);
      const list: { id: string; day: number; qty: number }[] = [];
      const trace: string[] = [JSON.stringify(start)];
      let maxDay = 45;
      if (round % 3 === 2) {
        const p = { day: 5 + rand(30), qty: 1 + rand(4) };
        list.push({ id: await t.legacyBuy(p.day, p.qty), ...p });
        trace.push(`導入前 ${p.day}日前 ${p.qty}個`);
        maxDay = p.day + 1; // 導入前の購入より前の日付は、基準の日に加わったものとして扱う仕様
      }
      for (let step = 0; step < 8; step++) {
        const action = list.length === 0 ? 0 : rand(4);
        if (action <= 1) {
          const p = { day: rand(maxDay), qty: 1 + rand(3) };
          list.push({ id: await t.buy(p.day, p.qty), ...p });
          trace.push(`登録 ${p.day}日前 ${p.qty}個`);
        } else {
          const p = list[rand(list.length)];
          if (action === 2) {
            p.qty = 1 + rand(4);
            await t.edit(p.id, p.qty);
            trace.push(`訂正 ${p.day}日前 → ${p.qty}個`);
          } else {
            await t.remove(p.id);
            list.splice(list.indexOf(p), 1);
            trace.push(`取消 ${p.day}日前`);
          }
        }
        const actual = await t.remaining();
        assert.ok(Math.abs(actual! - expected(start, list)) < 0.011, `${trace.join(' / ')}: ${actual} ≠ ${expected(start, list)}`);
      }
    } finally {
      await t.cleanup();
    }
  }
});

// --- 新方式の導入前に登録された購入との混在（SH031-B02） ---

scenario('導入前の購入（消費済み）を取り消しても、導入後の購入だけの残数になる（SH031-B02）', async (s) => {
  const legacy = await s.legacyBuy(20, 1); // 10日前に使い切っている
  const recent = await s.buy(5, 1);
  await s.buy(0, 2);
  assert.equal(await s.remaining(), 2.5);
  await s.remove(legacy);
  assert.equal(await s.remaining(), 2.5);
  await s.remove(recent);
  assert.equal(await s.remaining(), 2); // 今日の2個だけ
});

scenario('導入前の購入（残っている）を取り消すと残っていた分だけ減り、導入後の購入も正しく取り消せる（SH031-B02）', async (s) => {
  const legacy = await s.legacyBuy(8, 2);
  const recent = await s.buy(5, 1);
  await s.buy(0, 2);
  assert.equal(await s.remaining(), 4.2);
  await s.remove(legacy); // 5日前の1個から5日分を消費 + 今日の2個
  assert.equal(await s.remaining(), 2.5);
  await s.remove(recent);
  assert.equal(await s.remaining(), 2);
});

scenario('導入前の購入の数量を訂正したあとも、導入後の購入を計算し直せる（SH031-B02）', async (s) => {
  const legacy = await s.legacyBuy(20, 1);
  const recent = await s.buy(5, 1);
  await s.edit(legacy, 3); // 20日前の3個 → 今日1個 + 5日前の1個
  assert.equal(await s.remaining(), 2);
  await s.remove(recent);
  assert.equal(await s.remaining(), 1);
  await s.edit(legacy, 1);
  assert.equal(await s.remaining(), 0);
});

scenario('数えなおす前の購入を取り消しても、数えた値もその後の購入も変わらない（SH031-B02）', async (s) => {
  const before = await s.buy(10, 1);
  await s.countedAt(0, 4);
  const after = await s.buy(0, 2);
  await s.remove(before);
  assert.equal(await s.remaining(), 6);
  await s.remove(after);
  assert.equal(await s.remaining(), 4);
});

scenario('切れている品目の購入を訂正したあとに消費ペースを直しても、実在しない在庫が出ない（SH031-B02）', async (s) => {
  const legacy = await s.legacyBuy(60, 4);
  await s.edit(legacy, 5);
  assert.equal(await s.remaining(), 0);
  await prisma.item.update({ where: { id: s.itemId }, data: { daysPerUnit: 30 } });
  await refreshStockSnapshotForItem(s.itemId);
  assert.equal(await s.remaining(), 3); // 5個 - 60日/30日
});
