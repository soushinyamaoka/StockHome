// 過去の日付で購入を登録したときの在庫計算テスト。ローカルPostgresに対して実行する。
// 品目はすべて「1単位を10日で消費」。
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import authPlugin from '../plugins/auth';
import purchaseRoutes from './purchases';
import { prisma } from '../lib/prisma';
import { createPurchaseLogFromCandidate } from '../services/candidateIntake';
import { todayDateOnly, updateCountedInInventory } from '../services/stockCalc';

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
