-- DropIndex
DROP INDEX IF EXISTS "casefile_name_idx";

-- AlterTable
ALTER TABLE "ImpersonationSession" ADD COLUMN     "sessionId" UUID;

