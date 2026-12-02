-- CreateEnum
CREATE TYPE "EntryFormat" AS ENUM ('MARKDOWN', 'HTML');

-- AlterTable: existing entries stay Markdown.
ALTER TABLE "Entry" ADD COLUMN "format" "EntryFormat" NOT NULL DEFAULT 'MARKDOWN';
