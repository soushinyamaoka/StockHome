import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import bcrypt from 'bcryptjs';
import { changePasswordSchema, loginSchema } from '@stockhome/shared';
import { createAccountRateLimitPreHandler } from '../lib/accountRateLimit';
import { prisma } from '../lib/prisma';
import { parseBody } from '../utils/validate';

const authRoutes: FastifyPluginAsync = async (app) => {
  await app.register(rateLimit, { global: false });

  // ログイン
  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 20,
          timeWindow: '1 minute',
          keyGenerator: (req: FastifyRequest) => req.ip,
          errorResponseBuilder: () => ({
            statusCode: 429,
            error: 'Too Many Requests',
            message: 'しばらくしてから再度お試しください',
          }),
        },
      },
      preHandler: [
        createAccountRateLimitPreHandler({
          namespace: 'login',
          max: 5,
          windowMs: 15 * 60 * 1000,
          extractEmail: (body) => (body as { email?: string } | null)?.email,
        }),
      ],
    },
    async (req, reply) => {
    const data = parseBody(loginSchema, req.body, reply);
    if (!data) return;

    const user = await prisma.user.findUnique({ where: { email: data.email } });
    if (!user) return reply.code(401).send({ message: 'メールアドレスかパスワードが違います' });

    const ok = await bcrypt.compare(data.password, user.passwordHash);
    if (!ok) return reply.code(401).send({ message: 'メールアドレスかパスワードが違います' });

    // Check after the password so an attacker cannot distinguish disabled accounts.
    if (!user.isActive) {
      return reply.code(403).send({ message: 'このアカウントは利用できません' });
    }

    const member = await prisma.householdMember.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: 'asc' },
      include: { household: true },
    });
    if (!member) return reply.code(403).send({ message: '所属している家庭が見つかりません' });

    const token = await reply.jwtSign({ userId: user.id });
    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        householdId: member.householdId,
        householdName: member.household.name,
        role: member.role,
      },
    };
    }
  );

  // ログアウト（JWTはクライアント側で破棄するだけ）
  app.post('/logout', async () => ({ ok: true }));

  // パスワード変更（現在のパスワードを検証してから更新）
  app.post('/change-password', { preHandler: [app.authenticate] }, async (req, reply) => {
    const data = parseBody(changePasswordSchema, req.body, reply);
    if (!data) return;

    const user = await prisma.user.findUnique({ where: { id: req.auth.userId } });
    if (!user) return reply.code(404).send({ message: 'ユーザーが見つかりません' });

    const ok = await bcrypt.compare(data.currentPassword, user.passwordHash);
    // 401 にすると、アプリがログイン切れと判断してログアウトしてしまうため 400 で返す
    if (!ok) return reply.code(400).send({ message: '現在のパスワードが違います' });

    const passwordHash = await bcrypt.hash(data.newPassword, 10);
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash } });
    return { ok: true };
  });

  // 現在のユーザー
  app.get('/me', { preHandler: [app.authenticate] }, async (req) => {
    const { userId, householdId, role } = req.auth;
    const user = await prisma.user.findUnique({ where: { id: userId } });
    const household = await prisma.household.findUnique({ where: { id: householdId } });
    if (!user || !household) throw new Error('not found');
    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        householdId: household.id,
        householdName: household.name,
        role,
      },
    };
  });
};

export default authRoutes;
