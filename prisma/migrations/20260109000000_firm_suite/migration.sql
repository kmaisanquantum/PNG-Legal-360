
-- AlterTable
ALTER TABLE "Document" ADD COLUMN     "checkedOutAt" TIMESTAMP(3),
ADD COLUMN     "checkedOutBy" UUID,
ADD COLUMN     "folderId" UUID,
ADD COLUMN     "legalHold" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "legalHoldAt" TIMESTAMP(3),
ADD COLUMN     "legalHoldReason" TEXT,
ADD COLUMN     "virusScanDetail" TEXT,
ADD COLUMN     "virusScanStatus" TEXT NOT NULL DEFAULT 'NOT_SCANNED',
ADD COLUMN     "virusScannedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "DocumentFolder" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "matterId" UUID,
    "parentId" UUID,
    "name" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentFolder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatterEthicalWall" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MatterEthicalWall_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatterClosureItem" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "required" BOOLEAN NOT NULL DEFAULT true,
    "completedAt" TIMESTAMP(3),
    "completedBy" UUID,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MatterClosureItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LitigationEvent" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "eventDate" TIMESTAMP(3) NOT NULL,
    "eventType" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "court" TEXT,
    "outcome" TEXT,
    "nextStep" TEXT,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LitigationEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Attendance" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "checkIn" TIMESTAMP(3),
    "checkOut" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'PRESENT',
    "notes" TEXT,
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Attendance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TimeTimer" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "activityType" TEXT NOT NULL DEFAULT 'GENERAL',
    "narrative" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMP(3),
    "minutes" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'RUNNING',
    "createdBy" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TimeTimer_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DocumentFolder_tenantId_matterId_idx" ON "DocumentFolder"("tenantId", "matterId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentFolder_tenantId_matterId_path_key" ON "DocumentFolder"("tenantId", "matterId", "path");

-- CreateIndex
CREATE INDEX "MatterEthicalWall_tenantId_userId_idx" ON "MatterEthicalWall"("tenantId", "userId");

-- CreateIndex
CREATE INDEX "MatterEthicalWall_tenantId_matterId_idx" ON "MatterEthicalWall"("tenantId", "matterId");

-- CreateIndex
CREATE UNIQUE INDEX "MatterEthicalWall_tenantId_matterId_userId_key" ON "MatterEthicalWall"("tenantId", "matterId", "userId");

-- CreateIndex
CREATE INDEX "MatterClosureItem_tenantId_matterId_idx" ON "MatterClosureItem"("tenantId", "matterId");

-- CreateIndex
CREATE INDEX "LitigationEvent_tenantId_matterId_eventDate_idx" ON "LitigationEvent"("tenantId", "matterId", "eventDate");

-- CreateIndex
CREATE INDEX "Attendance_tenantId_date_idx" ON "Attendance"("tenantId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "Attendance_tenantId_userId_date_key" ON "Attendance"("tenantId", "userId", "date");

-- CreateIndex
CREATE INDEX "TimeTimer_tenantId_userId_status_idx" ON "TimeTimer"("tenantId", "userId", "status");

-- CreateIndex
CREATE INDEX "TimeTimer_tenantId_matterId_idx" ON "TimeTimer"("tenantId", "matterId");

