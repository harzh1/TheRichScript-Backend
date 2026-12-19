import prisma from '../config/db.js';
import { readdir } from 'node:fs/promises';
import { settings } from '../connect/oauth.js';

// Use a privileged, environment-scoped direct connection only for the release job.
// App settings stay on the Azure slot. Never log them or put them in artifacts.
const check = (condition,message)=>{ if (!condition) throw Error(message); };
try {
    const env = process.env.RELEASE_TARGET;
    check(['staging','production'].includes(env),'Invalid environment');
    const sha = process.env.GITHUB_SHA;
    check(/^[a-f0-9]{40}$/.test(sha),'Missing release revision');
    if (env==='production') {
        check(process.env.APPROVED_SHA===sha,'Production revision has not been approved');
        check(process.env.RECOVERY_POINT?.trim().length>=8,'Missing verified recovery point reference');
    }
    const direct = new URL(process.env.DIRECT_URL);
    check(process.env.DATABASE_URL===direct.href && ['postgresql:','postgres:'].includes(direct.protocol)
        && ['require','verify-full'].includes(direct.searchParams.get('sslmode')) &&
        !direct.searchParams.has('sslaccept'),'Use a dedicated TLS direct connection');
    check(!direct.searchParams.has('options') && direct.searchParams.getAll('sslmode').length===1,
        'Unexpected connection overrides');
    const stream = [];
    for await (const part of process.stdin) stream.push(part);
    const items = JSON.parse(Buffer.concat(stream).toString());
    const slot = Object.fromEntries(items.map(i=>[i.name,i]));
    for (const key of ['DATABASE_URL','DIRECT_URL','CONNECT_ORIGIN','CONNECT_CLIENTS','JWT_SECRET','RICHSCRIPT_ENV']) {
        check(slot[key]?.slotSetting && slot[key].value,'Missing slot-specific setting '+key);
    }
    for (const key of ['TELEGRAM_BOT_TOKEN','TELEGRAM_TOKEN','EMBEDDED_CRON','CRON_SECRET','CLOUDINARY_API_SECRET']) {
        if(slot[key]?.value) check(slot[key].slotSetting,'Non-sticky integration setting '+key);
    }
    if (env==='staging') check(!slot.TELEGRAM_BOT_TOKEN?.value && !slot.TELEGRAM_TOKEN?.value &&
        slot.EMBEDDED_CRON?.value!=='true','Staging background integrations must be off');
    check(slot.RICHSCRIPT_ENV.value===env && slot.NODE_ENV?.value==='production','Unexpected runtime environment');
    check(slot.ADMIN_MFA_KEY?.slotSetting && /^[a-f0-9]{64}$/i.test(slot.ADMIN_MFA_KEY.value) &&
        slot.ADMIN_MFA_KEY.value.toLowerCase()!==slot.JWT_SECRET.value.toLowerCase(),'Missing independent admin MFA key');
    check(slot.CONNECT_ORIGIN.value===process.env.CONNECT_ORIGIN && process.env.CONNECT_ORIGIN.startsWith('https://'),
        'Origin mismatch');
    check(!slot.JWT_SECRET.value.startsWith('@Microsoft.KeyVault(') &&
        slot.JWT_SECRET.value.trim().length>=32,'Resolve a strong slot-specific signing secret');
    process.env.JWT_SECRET=slot.JWT_SECRET.value;
    process.env.NODE_ENV='production';
    settings(process.env.CONNECT_ORIGIN,JSON.parse(slot.CONNECT_CLIENTS.value));
    for(const key of ['DATABASE_URL','DIRECT_URL']) {
        const target = new URL(slot[key].value);
        check(target.host===direct.host && target.pathname===direct.pathname &&
            ['require','verify-full'].includes(target.searchParams.get('sslmode')) &&
            !target.searchParams.has('sslaccept') && target.searchParams.getAll('sslmode').length===1 && !target.searchParams.has('options'),'Verify runtime and migration database targets');
    }
    const [marker] = await prisma.$queryRaw`SELECT current_setting('richscript.environment', true) AS target`;
    check(marker.target===env,'Wrong database marker');
    const migrations = await prisma.$queryRaw`SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE rolled_back_at IS NULL`;
    const applied = new Set(migrations.map(row=>row.migration_name));
    const known = (await readdir('prisma/migrations',{withFileTypes:true})).filter(i=>i.isDirectory()).map(i=>i.name);
    const approved = ['20261217000100_richscript_connect','20261217000200_connect_guardrails',
        '20261218000100_connect_limits','20261218000200_connect_dedup','20261218000300_connect_private',
        '20261220000100_admin','20261220000200_auth_version','20261220000300_connect_control'];
    check(migrations.every(row=>row.finished_at && known.includes(row.migration_name)) &&
        known.every(name=>applied.has(name)||approved.includes(name)),'Unexpected, failed or unrelated migration');
    console.log('Release prerequisites verified for '+env);
} catch {
    console.error('Release blocked. Check approval, backup, sticky settings, TLS, database marker and migration history.');
    process.exitCode = 1;
} finally { await prisma.$disconnect(); }
