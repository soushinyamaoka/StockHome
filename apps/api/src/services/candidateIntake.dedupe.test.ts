// 注文番号の無いメールの重複判定テスト。ローカルPostgresに対して実行する。
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BridgeCandidate } from '@stockhome/shared';
import { prisma } from '../lib/prisma';
import { processBridgeCandidates } from './candidateIntake';

let counter = 0;

async function createScope() {
  const tag = `${Date.now()}-${++counter}`;
  const household = await prisma.household.create({ data: { name: `dedupe-${tag}` } });
  const user = await prisma.user.create({
    data: { email: `dedupe-${tag}@example.invalid`, name: 'test', passwordHash: 'x' },
  });
  await prisma.householdMember.create({
    data: { householdId: household.id, userId: user.id, role: 'admin' },
  });
  return {
    candidate: (messageId: string, itemNameRaw: string, mailDate: string): BridgeCandidate => ({
      vendor: 'matsukiyo',
      mailMessageId: `${messageId}-${tag}`,
      importedByEmail: user.email,
      mailDate,
      mailType: 'order_confirm',
      mailPhase: 'ordered',
      itemNameRaw,
      detectedQty: 1,
      rawSubject: `ご注文ありがとうございます ${tag}`,
    }),
    cleanup: async () => {
      await prisma.household.delete({ where: { id: household.id } });
      await prisma.user.delete({ where: { id: user.id } });
    },
  };
}

test('注文番号の無い1通のメールに複数商品があれば、すべて取り込む', async () => {
  const s = await createScope();
  try {
    const mailDate = '2026-12-01T12:00:00+09:00';
    const batch = ['洗剤', 'シャンプー', '歯ブラシ'].map((n) => s.candidate('m1', n, mailDate));
    const first = await processBridgeCandidates(batch);
    assert.equal(first.saved, 3);
    const again = await processBridgeCandidates(batch);
    assert.equal(again.saved, 0);
    assert.equal(again.duplicates, 3);
  } finally {
    await s.cleanup();
  }
});

test('別メールでも、同じ日（JST）・同じ件名・同じ商品なら重複とみなす（早朝を含む）', async () => {
  const s = await createScope();
  try {
    const r = await processBridgeCandidates([
      s.candidate('m1', '洗剤', '2026-12-01T07:00:00+09:00'),
      s.candidate('m2', '洗剤', '2026-12-01T08:00:00+09:00'),
      s.candidate('m3', '洗剤', '2026-12-01T23:30:00+09:00'),
      s.candidate('m4', '洗剤', '2026-12-02T00:30:00+09:00'),
    ]);
    assert.equal(r.saved, 2);
    assert.equal(r.duplicates, 2);
  } finally {
    await s.cleanup();
  }
});
