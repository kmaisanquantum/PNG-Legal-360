-- AlterEnum
ALTER TYPE "ImpersonationStatus" ADD VALUE 'CONSENTED';

-- DropIndex
DROP INDEX IF EXISTS "casefile_name_idx";

