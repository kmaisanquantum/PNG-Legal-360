-- CreateEnum
CREATE TYPE "PaymentIntentStatus" AS ENUM ('PENDING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CourtFilingStatus" AS ENUM ('QUEUED', 'SUBMITTED', 'ACCEPTED', 'REJECTED');

-- DropIndex
DROP INDEX IF EXISTS "casefile_name_idx";

-- CreateTable
CREATE TABLE "PaymentIntent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "invoiceId" UUID NOT NULL,
    "amountToea" INTEGER NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'stub',
    "reference" TEXT NOT NULL,
    "status" "PaymentIntentStatus" NOT NULL DEFAULT 'PENDING',
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentIntent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CourtFiling" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "courtId" UUID,
    "documentId" UUID,
    "title" TEXT NOT NULL,
    "status" "CourtFilingStatus" NOT NULL DEFAULT 'QUEUED',
    "externalRef" TEXT,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CourtFiling_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PaymentIntent_reference_key" ON "PaymentIntent"("reference");

-- CreateIndex
CREATE INDEX "PaymentIntent_tenantId_invoiceId_idx" ON "PaymentIntent"("tenantId", "invoiceId");

-- CreateIndex
CREATE INDEX "CourtFiling_tenantId_matterId_idx" ON "CourtFiling"("tenantId", "matterId");

