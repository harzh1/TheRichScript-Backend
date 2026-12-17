import 'dotenv/config';
import prisma from '../config/db.js';

// Redact request details while retaining deduplication fingerprints, posting IDs
// and financial audit records. Never delete journals or financial operations.
export async function maintain(db,days=90) {
    if(!Number.isInteger(days)||days<31||days>3650) throw Error('Retention must be between 31 and 3650 days');
    const cutoff=new Date(Date.now()-days*86400000);
    const [buckets,logins,tokens,actions,history]=await db.$transaction([
        db.$executeRaw`DELETE FROM "ConnectWindow" WHERE "expiresAt"<now()`,
        db.agentConnection.deleteMany({where:{activatedAt:null,expiresAt:{lt:new Date()}}}),
        db.agentToken.deleteMany({where:{connection:{OR:[{revokedAt:{not:null}},{expiresAt:{lt:new Date()}}]}}}),
        db.$executeRaw`UPDATE "AgentAction" SET payload='{}',preview='[]'
            WHERE "createdAt"<${cutoff} AND "expiresAt"<now() AND payload<>'{}'::jsonb`,
        db.agentActivity.deleteMany({where:{createdAt:{lt:cutoff},event:{in:['READ','DENIED']}}})
    ]);
    return {buckets,logins:logins.count,tokens:tokens.count,actions,history:history.count};
}

if (process.argv.includes('--run-maintenance')) {
    try { console.log(JSON.stringify(await maintain(prisma,Number(process.env.CONNECT_RETENTION_DAYS || 90)))); }
    finally { await prisma.$disconnect(); }
}
