-- AlterTable
ALTER TABLE "markets" ADD COLUMN     "stake_close_ts" TIMESTAMP(3),
ADD COLUMN     "stake_launch_id" TEXT,
ADD COLUMN     "stake_lp_bps" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "stake_no" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "stake_settled_at" TIMESTAMP(3),
ADD COLUMN     "stake_yes" BIGINT NOT NULL DEFAULT 0;
