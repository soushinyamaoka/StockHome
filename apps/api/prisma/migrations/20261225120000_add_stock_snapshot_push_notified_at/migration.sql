-- AlterTable
ALTER TABLE "stock_snapshots" ADD COLUMN "push_notified_at" TIMESTAMP(3);

-- 適用時点で既にアラート中の品目は通知済みとみなす（適用直後の夜に一斉プッシュしないため）
UPDATE "stock_snapshots" SET "push_notified_at" = CURRENT_TIMESTAMP WHERE "alert_needed" = true;
