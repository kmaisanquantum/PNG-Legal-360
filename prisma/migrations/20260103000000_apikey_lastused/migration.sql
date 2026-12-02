-- DropIndex
DROP INDEX IF EXISTS "casefile_name_idx";

-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN     "lastUsedAt" TIMESTAMP(3);

