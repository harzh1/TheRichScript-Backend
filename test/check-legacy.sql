DO $$
BEGIN
  IF (SELECT count(*) FROM "Journal" WHERE "userId"='legacy' AND kind='OPENING') <> 2 OR
     (SELECT count(*) FROM "Transaction" WHERE id='before' AND amount=10) <> 1 OR
     EXISTS (SELECT FROM "Journal" WHERE "transactionId"='before') OR
     (SELECT value FROM "Asset" WHERE id='one') IS DISTINCT FROM 90.1234 OR
     (SELECT value FROM "Asset" WHERE id='two') IS DISTINCT FROM 60 OR
     (SELECT value FROM "Asset" WHERE id='empty') IS DISTINCT FROM 0 OR
     (SELECT sum(amount) FROM "LedgerEntry" WHERE "assetId"='one') IS DISTINCT FROM 90.1234 OR
     (SELECT sum(amount) FROM "LedgerEntry" WHERE "assetId"='two') IS DISTINCT FROM 60
  THEN RAISE EXCEPTION 'Unexpected opening balances or changed history'; END IF;
END $$;
