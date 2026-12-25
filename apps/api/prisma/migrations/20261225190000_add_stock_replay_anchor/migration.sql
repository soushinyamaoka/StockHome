-- AlterTable
ALTER TABLE "purchase_logs" ADD COLUMN "stock_counted_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "item_runtime_states" ADD COLUMN "stock_anchor_at" TIMESTAMP(3),
ADD COLUMN "stock_anchor_qty" DOUBLE PRECISION;
