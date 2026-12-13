import 'dotenv/config';
import prisma from '../config/db.js';

try {
    const [result] = await prisma.$queryRaw`
        SELECT count(*)::int AS mismatches FROM (
            SELECT a.id FROM "Asset" a LEFT JOIN "LedgerEntry" l
              ON l."userId"=a."userId" AND l."assetId"=a.id
            GROUP BY a.id HAVING a.value <> COALESCE(sum(l.amount),0)
            UNION ALL
            SELECT "journalId" FROM "LedgerEntry" GROUP BY "journalId", currency HAVING sum(amount)<>0
        ) invalid`;
    console.log('Ledger discrepancies:', result.mismatches);
    if (result.mismatches) process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
