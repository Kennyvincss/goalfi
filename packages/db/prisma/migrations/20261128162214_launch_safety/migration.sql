-- CreateEnum
CREATE TYPE "OverrideStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'ADMIN_ALERT';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "deleted_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "override_requests" (
    "id" TEXT NOT NULL,
    "challengeId" TEXT NOT NULL,
    "outcome" "Outcome" NOT NULL,
    "computed" "Outcome" NOT NULL,
    "reason" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "status" "OverrideStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decisionNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "override_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "override_requests_status_idx" ON "override_requests"("status");

-- CreateIndex
CREATE INDEX "override_requests_challengeId_idx" ON "override_requests"("challengeId");

-- AddForeignKey
ALTER TABLE "override_requests" ADD CONSTRAINT "override_requests_challengeId_fkey" FOREIGN KEY ("challengeId") REFERENCES "challenges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "override_requests" ADD CONSTRAINT "override_requests_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "override_requests" ADD CONSTRAINT "override_requests_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
