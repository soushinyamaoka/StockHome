// パスワード変更と新規登録の停止のHTTP境界テスト。ローカルPostgresに対して実行する。
import 'dotenv/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import Fastify from 'fastify';
import authPlugin from '../plugins/auth';
import authRoutes from './auth';
import { prisma } from '../lib/prisma';

async function buildApp() {
  const app = Fastify();
  await app.register(authPlugin);
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.ready();
  return app;
}

test('現在のパスワードが違うときは401ではなく400を返す（401だとアプリがログアウトする）', async () => {
  const tag = `${Date.now()}`;
  const email = `change-password-${tag}@example.invalid`;
  const household = await prisma.household.create({ data: { name: `change-password-${tag}` } });
  const user = await prisma.user.create({
    data: { email, name: 'test', passwordHash: await bcrypt.hash('old-password-1', 4) },
  });
  await prisma.householdMember.create({
    data: { householdId: household.id, userId: user.id, role: 'member' },
  });
  const app = await buildApp();
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'old-password-1' },
    });
    const headers = { authorization: `Bearer ${login.json().token}` };
    const change = (currentPassword: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/change-password',
        headers,
        payload: { currentPassword, newPassword: 'new-password-1' },
      });

    const wrong = await change('wrong-password');
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().message, '現在のパスワードが違います');
    const unchanged = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(await bcrypt.compare('old-password-1', unchanged.passwordHash), true);

    assert.equal((await change('old-password-1')).statusCode, 200);
    const changed = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(await bcrypt.compare('new-password-1', changed.passwordHash), true);
  } finally {
    await app.close();
    await prisma.household.delete({ where: { id: household.id } });
    await prisma.user.delete({ where: { id: user.id } });
  }
});

test('新規登録のAPIは無く、ユーザーも家庭も作られない', async () => {
  const email = `register-closed-${Date.now()}@example.invalid`;
  const app = await buildApp();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password-123', name: 'test', householdName: email },
    });
    const created = await prisma.user.findUnique({ where: { email } });
    await prisma.household.deleteMany({ where: { name: email } });
    await prisma.user.deleteMany({ where: { email } });
    assert.equal(res.statusCode, 404);
    assert.equal(created, null);
  } finally {
    await app.close();
  }
});
