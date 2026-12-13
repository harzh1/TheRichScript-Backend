BEGIN;
LOCK TABLE "Asset", "Transaction" IN ACCESS EXCLUSIVE MODE;
-- DropForeignKey
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_userId_fkey";

-- DropForeignKey
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_assetId_fkey";

-- DropForeignKey
ALTER TABLE "Transaction" DROP CONSTRAINT "Transaction_toAssetId_fkey";

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "goalId" TEXT,
ADD COLUMN     "reportingCurrency" VARCHAR(3);

-- AlterTable
ALTER TABLE "Goal" ADD COLUMN     "deletedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "Journal" (
    "snapshot" JSONB,
    "lineCount" INTEGER NOT NULL DEFAULT 2 CHECK ("lineCount" IN (2,4)),
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "transactionId" TEXT,
    "kind" TEXT NOT NULL,
    "reversalOfId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Journal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerEntry" (
    "journalId" TEXT NOT NULL,
    "line" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "assetId" TEXT,
    "currency" VARCHAR(3) NOT NULL,
    "amount" DECIMAL(19,4) NOT NULL,

    CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("journalId","line")
);

-- CreateTable
CREATE TABLE "FinancialOperation" (
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinancialOperation_pkey" PRIMARY KEY ("userId","key")
);

-- CreateTable
CREATE TABLE "ScheduleOccurrence" (
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "scheduleId" TEXT NOT NULL,
    "dueAt" TIMESTAMPTZ(3) NOT NULL,
    "transactionId" TEXT NOT NULL,

    CONSTRAINT "ScheduleOccurrence_pkey" PRIMARY KEY ("userId","kind","scheduleId","dueAt")
);

-- CreateTable
CREATE TABLE "OutboxEvent" (
    "id" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deliveredAt" TIMESTAMP(3),

    CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Journal_reversalOfId_key" ON "Journal"("reversalOfId");

-- CreateIndex
CREATE INDEX "Journal_userId_transactionId_idx" ON "Journal"("userId", "transactionId");

-- CreateIndex
CREATE UNIQUE INDEX "Journal_userId_id_key" ON "Journal"("userId", "id");

-- CreateIndex
CREATE INDEX "LedgerEntry_userId_assetId_idx" ON "LedgerEntry"("userId", "assetId");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduleOccurrence_transactionId_key" ON "ScheduleOccurrence"("transactionId");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduleOccurrence_userId_transactionId_key" ON "ScheduleOccurrence"("userId", "transactionId");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxEvent_eventKey_key" ON "OutboxEvent"("eventKey");

-- CreateIndex
CREATE INDEX "OutboxEvent_deliveredAt_availableAt_idx" ON "OutboxEvent"("deliveredAt", "availableAt");

-- CreateIndex
CREATE UNIQUE INDEX "Asset_userId_id_currency_key" ON "Asset"("userId", "id", "currency");

-- CreateIndex
CREATE UNIQUE INDEX "Asset_userId_id_key" ON "Asset"("userId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Transaction_userId_id_key" ON "Transaction"("userId", "id");

-- CreateIndex
CREATE INDEX "PlannedExpense_type_nextDueDate_idx" ON "PlannedExpense"("type", "nextDueDate");

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_toAssetId_fkey" FOREIGN KEY ("toAssetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Journal" ADD CONSTRAINT "Journal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Journal" ADD CONSTRAINT "Journal_userId_transactionId_fkey" FOREIGN KEY ("userId", "transactionId") REFERENCES "Transaction"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Journal" ADD CONSTRAINT "Journal_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "Journal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_userId_journalId_fkey" FOREIGN KEY ("userId", "journalId") REFERENCES "Journal"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerEntry" ADD CONSTRAINT "LedgerEntry_userId_assetId_currency_fkey" FOREIGN KEY ("userId", "assetId", "currency") REFERENCES "Asset"("userId", "id", "currency") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinancialOperation" ADD CONSTRAINT "FinancialOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduleOccurrence" ADD CONSTRAINT "ScheduleOccurrence_userId_transactionId_fkey" FOREIGN KEY ("userId", "transactionId") REFERENCES "Transaction"("userId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A currency belongs to the booked account. Never infer historical movement
-- from legacy transactions whose exact FX legs may be unavailable.
UPDATE "Transaction" t SET "reportingCurrency" = u.currency FROM "User" u WHERE u.id=t."userId";

ALTER TABLE "LedgerEntry" ADD CHECK (amount <> 0 AND amount <> 'NaN'::numeric),
  ADD CHECK ((account='ASSET') = ("assetId" IS NOT NULL)),
  ADD CHECK (account IN ('ASSET','OPENING','ADJUSTMENT','EXPENSE','INCOME','FX','GOAL','RECEIVABLE','PAYABLE'));
ALTER TABLE "Journal" ADD CHECK ((kind='REVERSAL') = ("reversalOfId" IS NOT NULL));
ALTER TABLE "Journal" ADD FOREIGN KEY ("userId","reversalOfId") REFERENCES "Journal"("userId",id);

-- Fail the whole migration if any existing relationship crosses owners.
ALTER TABLE "Transaction" ADD FOREIGN KEY ("userId","assetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "Transaction" ADD FOREIGN KEY ("userId","toAssetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "Goal" ADD FOREIGN KEY ("userId","sourceAssetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "Goal" ADD FOREIGN KEY ("userId","targetAssetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "PlannedExpense" ADD FOREIGN KEY ("userId","assetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "PlannedExpense" ADD FOREIGN KEY ("userId","targetAssetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "Debt" ADD FOREIGN KEY ("userId","assetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "IncomeSource" ADD FOREIGN KEY ("userId","defaultAssetId") REFERENCES "Asset"("userId",id);
ALTER TABLE "Contact" ADD UNIQUE ("userId",id);
ALTER TABLE "Debt" ADD FOREIGN KEY ("userId","contactId") REFERENCES "Contact"("userId",id);
ALTER TABLE "UserAssetType" ADD UNIQUE ("userId",id);
ALTER TABLE "Asset" ADD FOREIGN KEY ("userId","typeId") REFERENCES "UserAssetType"("userId",id);
ALTER TABLE "UserCategory" ADD UNIQUE ("userId",id);
ALTER TABLE "Transaction" ADD FOREIGN KEY ("userId","categoryId") REFERENCES "UserCategory"("userId",id);
ALTER TABLE "PlannedExpense" ADD FOREIGN KEY ("userId","categoryId") REFERENCES "UserCategory"("userId",id);
ALTER TABLE "IncomeSource" ADD UNIQUE ("userId",id);
ALTER TABLE "Transaction" ADD FOREIGN KEY ("userId","incomeSourceId") REFERENCES "IncomeSource"("userId",id);
ALTER TABLE "Goal" ADD UNIQUE ("userId",id);
ALTER TABLE "Transaction" ADD FOREIGN KEY ("userId","goalId") REFERENCES "Goal"("userId",id);
ALTER TABLE "Debt" ADD UNIQUE ("userId",id);
ALTER TABLE "Transaction" ADD FOREIGN KEY ("userId","linkedDebtId") REFERENCES "Debt"("userId",id);

INSERT INTO "Journal" (id,"userId",kind)
SELECT 'opening:'||id,"userId",'OPENING' FROM "Asset" WHERE value <> 0;
INSERT INTO "LedgerEntry" ("journalId",line,"userId",account,"assetId",currency,amount)
SELECT 'opening:'||id,0,"userId",'ASSET',id,currency,value FROM "Asset" WHERE value <> 0
UNION ALL
SELECT 'opening:'||id,1,"userId",'OPENING',NULL,currency,-value FROM "Asset" WHERE value <> 0;

CREATE FUNCTION ledger_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Posted journals and entries are immutable';
END $$;
CREATE TRIGGER immutable_journal BEFORE UPDATE OR DELETE ON "Journal"
FOR EACH ROW EXECUTE FUNCTION ledger_immutable();
CREATE TRIGGER immutable_entry BEFORE UPDATE OR DELETE ON "LedgerEntry"
FOR EACH ROW EXECUTE FUNCTION ledger_immutable();

CREATE FUNCTION ledger_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM "LedgerEntry" WHERE "journalId"=NEW.id) <> NEW."lineCount"
    OR NOT EXISTS (SELECT FROM "LedgerEntry" WHERE "journalId"=NEW.id AND account='ASSET')
    OR EXISTS (SELECT FROM "LedgerEntry" WHERE "journalId"=NEW.id GROUP BY currency HAVING sum(amount)<>0)
  THEN RAISE EXCEPTION 'Empty or unbalanced journal'; END IF;
  IF NEW.kind='REVERSAL' AND (
    NOT EXISTS (SELECT FROM "Journal" WHERE id=NEW."reversalOfId" AND kind <> 'REVERSAL'
      AND "transactionId" IS NOT DISTINCT FROM NEW."transactionId")
    OR EXISTS (SELECT FROM "LedgerEntry" WHERE "journalId" IN (NEW.id, NEW."reversalOfId")
      GROUP BY line,account,"assetId",currency HAVING sum(amount)<>0)
  ) THEN RAISE EXCEPTION 'Invalid reversal'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER balanced_journal AFTER INSERT ON "Journal"
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check();

CREATE FUNCTION ledger_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The header and all its lines must be written in one transaction.
  IF NOT EXISTS (SELECT FROM "Journal" WHERE id=NEW."journalId"
    AND NEW.line >= 0 AND NEW.line < "lineCount" AND xmin=pg_current_xact_id()::xid)
  THEN RAISE EXCEPTION 'Journal is closed'; END IF;
  IF NEW.account='ASSET' THEN
    UPDATE "Asset" SET value=value+NEW.amount, "updatedAt"=CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
      WHERE id=NEW."assetId" AND "userId"=NEW."userId" AND currency=NEW.currency
        AND "deletedAt" IS NULL AND (NEW.amount>0 OR value+NEW.amount>=0);
    IF NOT FOUND THEN RAISE EXCEPTION 'Unavailable asset or insufficient funds'; END IF;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER apply_entry AFTER INSERT ON "LedgerEntry" FOR EACH ROW EXECUTE FUNCTION ledger_apply();

CREATE FUNCTION guard_asset_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='INSERT' AND NEW.value<>0) OR
     (TG_OP='UPDATE' AND NEW.value<>OLD.value AND pg_trigger_depth()=1)
  THEN RAISE EXCEPTION 'Balance changes require ledger entries'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_balance BEFORE INSERT OR UPDATE ON "Asset" FOR EACH ROW EXECUTE FUNCTION guard_asset_balance();

-- Replace the legacy single-column relationships after validating owner pairs.
ALTER TABLE "Journal" DROP CONSTRAINT IF EXISTS "Journal_reversalOfId_fkey";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_assetId_fkey";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_toAssetId_fkey";
ALTER TABLE "Goal" DROP CONSTRAINT IF EXISTS "Goal_sourceAssetId_fkey";
ALTER TABLE "Goal" DROP CONSTRAINT IF EXISTS "Goal_targetAssetId_fkey";
ALTER TABLE "PlannedExpense" DROP CONSTRAINT IF EXISTS "PlannedExpense_assetId_fkey";
ALTER TABLE "PlannedExpense" DROP CONSTRAINT IF EXISTS "PlannedExpense_targetAssetId_fkey";
ALTER TABLE "Debt" DROP CONSTRAINT IF EXISTS "Debt_assetId_fkey";
ALTER TABLE "IncomeSource" DROP CONSTRAINT IF EXISTS "IncomeSource_defaultAssetId_fkey";
ALTER TABLE "Debt" DROP CONSTRAINT IF EXISTS "Debt_contactId_fkey";
ALTER TABLE "Asset" DROP CONSTRAINT IF EXISTS "Asset_typeId_fkey";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_categoryId_fkey";
ALTER TABLE "PlannedExpense" DROP CONSTRAINT IF EXISTS "PlannedExpense_categoryId_fkey";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_incomeSourceId_fkey";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_goalId_fkey";
ALTER TABLE "Transaction" DROP CONSTRAINT IF EXISTS "Transaction_linkedDebtId_fkey";
CREATE UNIQUE INDEX "Journal_userId_reversalOfId_key" ON "Journal"("userId","reversalOfId");

-- Require the posting service for new financial records, including direct SQL writes.
CREATE FUNCTION require_posting() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NOT EXISTS (SELECT FROM "Journal" WHERE "transactionId"=NEW.id AND "userId"=NEW."userId"
    AND xmin=pg_current_xact_id()::xid AND (kind='REVERSAL') = (NEW."deletedAt" IS NOT NULL))
  THEN RAISE EXCEPTION 'Financial changes require a journal'; END IF;
  RETURN NULL;
END $body$;
CREATE CONSTRAINT TRIGGER transaction_posted AFTER INSERT OR UPDATE OF
  "assetId","toAssetId",type,amount,currency,"exchangeRate","targetAmount","baseAmount","reportingCurrency","deletedAt"
ON "Transaction" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_posting();

CREATE FUNCTION guard_reporting_currency() RETURNS trigger LANGUAGE plpgsql AS $body$
BEGIN
  IF NEW.currency<>OLD.currency AND EXISTS (SELECT FROM "Transaction" WHERE "userId"=OLD.id)
  THEN RAISE EXCEPTION 'Reporting currency is fixed after posting'; END IF;
  RETURN NEW;
END $body$;
CREATE TRIGGER fixed_reporting_currency BEFORE UPDATE OF currency ON "User"
FOR EACH ROW EXECUTE FUNCTION guard_reporting_currency();
-- Keep opening journals private even between migrations on hosted databases.
ALTER TABLE "Journal" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "LedgerEntry" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "FinancialOperation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ScheduleOccurrence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "OutboxEvent" ENABLE ROW LEVEL SECURITY;
COMMIT;
