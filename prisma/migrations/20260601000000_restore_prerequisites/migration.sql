-- Restore prerequisites missing from the original migration history.
-- Existing installations already containing these columns keep their data.
ALTER TYPE "Frequency" ADD VALUE IF NOT EXISTS 'DAILY' BEFORE 'WEEKLY';
ALTER TYPE "TransactionType" ADD VALUE IF NOT EXISTS 'TRANSFER';
DO $$ BEGIN
  CREATE TYPE "IncomeCategoryType" AS ENUM ('ACTIVE','PASSIVE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "country" text NOT NULL DEFAULT 'IN',
 ADD COLUMN IF NOT EXISTS "currency" text NOT NULL DEFAULT 'INR',
 ADD COLUMN IF NOT EXISTS "avatarUrl" text;
ALTER TABLE "Debt" ALTER COLUMN "dueDate" DROP NOT NULL;
ALTER TABLE "Goal" ADD COLUMN IF NOT EXISTS "imageUrls" text[],
 ADD COLUMN IF NOT EXISTS "targetAssetId" text REFERENCES "Asset"(id) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "PlannedExpense" ADD COLUMN IF NOT EXISTS "targetAssetId" text REFERENCES "Asset"(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE TABLE IF NOT EXISTS "IncomeSource" (
 id text PRIMARY KEY, "userId" text NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 name text NOT NULL, type "IncomeCategoryType" NOT NULL DEFAULT 'ACTIVE',
 "isFixed" boolean NOT NULL DEFAULT true, "expectedAmount" decimal(19,4), frequency "Frequency",
 "defaultAssetId" text REFERENCES "Asset"(id) ON DELETE SET NULL ON UPDATE CASCADE,
 description text, "iconUrl" text, "isActive" boolean NOT NULL DEFAULT true,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL,
 UNIQUE ("userId", name)
);
ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "linkedDebtId" text,
 ADD COLUMN IF NOT EXISTS "linkedDebtAction" text,
 ADD COLUMN IF NOT EXISTS "toAssetId" text REFERENCES "Asset"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 ADD COLUMN IF NOT EXISTS "incomeSourceId" text REFERENCES "IncomeSource"(id) ON DELETE SET NULL ON UPDATE CASCADE;
CREATE TABLE IF NOT EXISTS "RefreshToken" (
 id text PRIMARY KEY, token text NOT NULL UNIQUE,
 "userId" text NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
 "expiresAt" timestamp(3) NOT NULL, revoked boolean NOT NULL DEFAULT false,
 "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" timestamp(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "RefreshToken_userId_idx" ON "RefreshToken"("userId");
CREATE INDEX IF NOT EXISTS "RefreshToken_token_idx" ON "RefreshToken"(token);
