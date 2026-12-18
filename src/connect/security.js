import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import proxyaddr from 'proxy-addr';
import { ipKeyGenerator } from 'express-rate-limit';
import prisma from '../config/db.js';
import { config } from '../config/config.js';

const networks = (process.env.CONNECT_TRUSTED_PROXIES || '').split(',').map(v=>v.trim()).filter(Boolean);
if (networks.some(v=>!isIP(v.split('/')[0]) || /\/0+$/.test(v))) throw Error('Use explicit proxy addresses or restricted CIDRs');
const trust = proxyaddr.compile(networks);
export function clientKey(req) {
    // Do not change Express proxy behavior for existing REST routes.
    const raw = proxyaddr(req,trust);
    const address = isIP(raw) ? raw : raw.replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
    return ipKeyGenerator(isIP(address) ? address : req.socket.remoteAddress);
}

export function alert(event, count) {
    // Allowlisted event names only. No callback parameters, tokens, email or account data.
    console.warn(JSON.stringify({service:'richscript-connect',event,count}));
}

export async function consume(group,identity,limit,seconds=60) {
    const key = createHmac('sha256',config.jwtSecret).update('connect-limit/'+group+'/'+identity).digest('hex');
    const [bucket] = await prisma.$queryRaw`
        INSERT INTO "ConnectWindow" ("key","count","expiresAt")
        VALUES (${key},1,now()+make_interval(secs => ${seconds}::int))
        ON CONFLICT ("key") DO UPDATE SET
          "count"=CASE WHEN "ConnectWindow"."expiresAt"<=now() THEN 1
                      ELSE LEAST("ConnectWindow"."count"+1,1000000) END,
          "expiresAt"=CASE WHEN "ConnectWindow"."expiresAt"<=now() THEN EXCLUDED."expiresAt"
                          ELSE "ConnectWindow"."expiresAt" END
        RETURNING "count",GREATEST(1,ceil(extract(epoch FROM "expiresAt"-now())))::int AS retry`;
    if(bucket.count===limit+1) alert('rate_limit_'+group,bucket.count);
    return bucket.count>limit ? bucket.retry : 0;
}

export const throttle = (group,limit,identify=clientKey,seconds=60) => async (req,res,next)=>{
    const retry = await consume(group,identify(req),limit,seconds);
    if (!retry) return next();
    res.set('Retry-After',String(retry));
    res.status(429).json({success:false,error:'Too many requests. Try again later.'});
};

export async function connectReady() {
    const [row] = await prisma.$queryRaw`
        SELECT EXISTS (SELECT 1 FROM "_prisma_migrations"
          WHERE migration_name='20261218000300_connect_private'
            AND finished_at IS NOT NULL AND rolled_back_at IS NULL)
        AND (SELECT count(*)=5 FROM pg_class t
            WHERE t.relnamespace='public'::regnamespace AND t.relrowsecurity
            AND t.relname IN ('AgentConnection','AgentToken','AgentAction','AgentActivity','ConnectWindow')
            AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname IN ('anon','authenticated')
                AND has_table_privilege(r.oid,t.oid,'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')))
        AND EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='revoke_richscript_connections'
            AND tgrelid='"User"'::regclass AND tgenabled IN ('O','A')) AS ready`;
    return row.ready;
}
