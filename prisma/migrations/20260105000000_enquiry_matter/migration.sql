-- DropIndex
DROP INDEX IF EXISTS "casefile_name_idx";

-- AlterTable
ALTER TABLE "Enquiry" ADD COLUMN     "matterId" UUID;

