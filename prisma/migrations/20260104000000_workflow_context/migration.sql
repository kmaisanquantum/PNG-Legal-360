-- DropIndex
DROP INDEX IF EXISTS "casefile_name_idx";

-- AlterTable
ALTER TABLE "WorkflowInstance" ADD COLUMN     "context" JSONB NOT NULL DEFAULT '{}';

