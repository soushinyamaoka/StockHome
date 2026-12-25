// 夜間バッチのプッシュ対象判定テスト。ローカルPostgresに対して実行する。
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../lib/prisma';
import { runDailyBatch } from './batch';
import { refreshStockSnapshotForItem } from './stockCalc';

let counter = 0;

async function createScope() {
  const tag = `${Date.now()}-${++counter}`;
  const household = await prisma.household.create({ data: { name: `push-${tag}` } });
  const user = await prisma.user.create({
    data: { email: `push-${tag}@example.invalid`, name: 'test', passwordHash: 'x' },
  });
  await prisma.householdMember.create({
    data: { householdId: household.id, userId: user.id, role: 'admin' },
  });
  const item = await prisma.item.create({
    data: {
      householdId: household.id,
      itemName: `item-${tag}`,
      daysPerUnit: 1,
      defaultPurchaseQty: 1,
      leadDays: 1,
      runtimeState: {
        create: { householdId: household.id, manualOverrideQty: 0, manualOverrideAt: new Date() },
      },
    },
  });
  return {
    tag,
    householdId: household.id,
    userId: user.id,
    itemId: item.id,
    setState: (data: { manualOverrideQty?: number; snoozeUntil?: Date | null }) =>
      prisma.itemRuntimeState.update({ where: { itemId: item.id }, data }),
    newAlerts: async () => (await runDailyBatch(undefined, { householdId: household.id })).newAlerts,
    cleanup: async () => {
      await prisma.household.delete({ where: { id: household.id } });
      await prisma.user.delete({ where: { id: user.id } });
    },
  };
}

test('日中の再計算で先にアラートになった品目も、その夜に1回だけプッシュ対象になる', async () => {
  const s = await createScope();
  try {
    await refreshStockSnapshotForItem(s.itemId);
    assert.equal(await s.newAlerts(), 1);
    assert.equal(await s.newAlerts(), 0);
  } finally {
    await s.cleanup();
  }
});

test('スヌーズ中は対象外で、スヌーズが明けた夜に再びプッシュ対象になる', async () => {
  const s = await createScope();
  try {
    assert.equal(await s.newAlerts(), 1);
    await s.setState({ snoozeUntil: new Date(Date.now() + 60 * 60 * 1000) });
    assert.equal(await s.newAlerts(), 0);
    await s.setState({ snoozeUntil: new Date(Date.now() - 1000) });
    assert.equal(await s.newAlerts(), 1);
    assert.equal(await s.newAlerts(), 0);
  } finally {
    await s.cleanup();
  }
});

test('在庫が回復したあと再び切れそうになれば、もう一度プッシュ対象になる', async () => {
  const s = await createScope();
  try {
    assert.equal(await s.newAlerts(), 1);
    await s.setState({ manualOverrideQty: 100 });
    assert.equal(await s.newAlerts(), 0);
    await s.setState({ manualOverrideQty: 0 });
    assert.equal(await s.newAlerts(), 1);
  } finally {
    await s.cleanup();
  }
});

test('プッシュが誰にも受け付けられなかった夜の分は、翌晩もう一度対象になる', async () => {
  const s = await createScope();
  const originalFetch = globalThis.fetch;
  try {
    await prisma.pushDevice.create({
      data: {
        householdId: s.householdId,
        userId: s.userId,
        expoPushToken: `ExponentPushToken[test-${s.tag}]`,
        platform: 'android',
      },
    });
    let ticket: Record<string, unknown> = { status: 'error', details: { error: 'MessageRateExceeded' } };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [ticket] }), { status: 200 })) as typeof fetch;
    assert.equal(await s.newAlerts(), 1);
    ticket = { status: 'ok' };
    assert.equal(await s.newAlerts(), 1);
    assert.equal(await s.newAlerts(), 0);
  } finally {
    globalThis.fetch = originalFetch;
    await s.cleanup();
  }
});
