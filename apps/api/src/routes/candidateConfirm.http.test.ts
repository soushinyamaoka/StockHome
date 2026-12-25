// 取込候補の確定・無視の同時実行テスト（二重登録の防止）。ローカルPostgresに対して実行する。
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import authPlugin from '../plugins/auth';
import importCandidateRoutes from './importCandidates';
import { prisma } from '../lib/prisma';

let counter = 0;

async function createScope() {
  const tag = `${Date.now()}-${++counter}`;
  const household = await prisma.household.create({ data: { name: `confirm-${tag}` } });
  const user = await prisma.user.create({
    data: { email: `confirm-${tag}@example.invalid`, name: 'test', passwordHash: 'x' },
  });
  await prisma.householdMember.create({
    data: { householdId: household.id, userId: user.id, role: 'admin' },
  });
  const item = await prisma.item.create({
    data: { householdId: household.id, itemName: `item-${tag}`, daysPerUnit: 10, defaultPurchaseQty: 1 },
  });
  const candidate = await prisma.importOrderCandidate.create({
    data: {
      householdId: household.id,
      vendor: 'amazon',
      mailMessageId: `confirm-${tag}`,
      importedByEmail: user.email,
      mailDate: new Date(),
      mailType: 'order_confirm',
      mailPhase: 'ordered',
      itemNameRaw: `raw-${tag}`,
      detectedQty: 1,
      candidateStatus: 'ordered',
    },
  });

  const app = Fastify();
  await app.register(authPlugin);
  await app.register(async (instance) => {
    instance.addHook('preHandler', instance.authenticate);
    await instance.register(importCandidateRoutes, { prefix: '/api/import-candidates' });
  });
  await app.ready();
  const token = app.jwt.sign({ userId: user.id });
  const post = (action: string, payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/import-candidates/${candidate.id}/${action}`,
      headers: { authorization: `Bearer ${token}` },
      payload,
    });

  return {
    itemId: item.id,
    candidateId: candidate.id,
    confirm: () => post('confirm', { matchedItemId: item.id }),
    ignore: () => post('ignore'),
    cleanup: async () => {
      await app.close();
      await prisma.household.delete({ where: { id: household.id } });
      await prisma.user.delete({ where: { id: user.id } });
    },
  };
}

test('同じ候補を同時に確定しても、購入と在庫加算は1回だけ', async () => {
  const scope = await createScope();
  try {
    const results = await Promise.all([scope.confirm(), scope.confirm(), scope.confirm()]);
    assert.equal(await prisma.purchaseLog.count({ where: { itemId: scope.itemId } }), 1);
    const state = await prisma.itemRuntimeState.findUniqueOrThrow({ where: { itemId: scope.itemId } });
    assert.equal(state.manualOverrideQty, 1);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [200, 409, 409]);
  } finally {
    await scope.cleanup();
  }
});

test('確定済みの候補は無視できず、確定のまま残る', async () => {
  const scope = await createScope();
  try {
    assert.equal((await scope.confirm()).statusCode, 200);
    assert.equal((await scope.ignore()).statusCode, 409);
    const candidate = await prisma.importOrderCandidate.findUniqueOrThrow({ where: { id: scope.candidateId } });
    assert.equal(candidate.candidateStatus, 'confirmed');
  } finally {
    await scope.cleanup();
  }
});

test('確定と無視が同時に来ても、購入の有無と候補の状態が食い違わない', async () => {
  const scope = await createScope();
  try {
    await Promise.all([scope.confirm(), scope.ignore()]);
    const candidate = await prisma.importOrderCandidate.findUniqueOrThrow({ where: { id: scope.candidateId } });
    const purchases = await prisma.purchaseLog.count({ where: { itemId: scope.itemId } });
    assert.equal(purchases, candidate.candidateStatus === 'confirmed' ? 1 : 0);
  } finally {
    await scope.cleanup();
  }
});

test('確定の計算後、ロック取得前に発送メールで候補が更新されたら、古い内容で確定せず409を返す（SH030-B02）', async () => {
  const scope = await createScope();
  try {
    let confirming: ReturnType<typeof scope.confirm> | undefined;
    // 候補行のロックを先に取り、確定処理がロック待ちに入ってから候補を更新する
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM import_order_candidates WHERE id = ${scope.candidateId} FOR UPDATE`;
        confirming = scope.confirm();
        confirming.then(undefined, () => {});
        for (let i = 0; ; i++) {
          const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          if (waiting > 0) break;
          assert.ok(i < 100, '確定処理がロック待ちにならない');
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await tx.importOrderCandidate.update({
          where: { id: scope.candidateId },
          data: { candidateStatus: 'shipped', mailPhase: 'shipped', fulfillmentStatus: 'shipped', detectedQty: 3 },
        });
      },
      { timeout: 15000 }
    );
    assert.equal((await confirming!).statusCode, 409);
    assert.equal(await prisma.purchaseLog.count({ where: { itemId: scope.itemId } }), 0);

    // 更新後の内容であらためて確定すると、新しい数量で登録される
    assert.equal((await scope.confirm()).statusCode, 200);
    const purchase = await prisma.purchaseLog.findFirstOrThrow({ where: { itemId: scope.itemId } });
    assert.equal(purchase.qty, 3);
    assert.equal(purchase.fulfillmentStatus, 'shipped');
  } finally {
    await scope.cleanup();
  }
});
