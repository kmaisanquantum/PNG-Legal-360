-- DropIndex
DROP INDEX "casefile_name_idx";

-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "lastUsedAt" TIMESTAMP(3);

