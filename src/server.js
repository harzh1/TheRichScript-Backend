import app from './app.js';
import prisma from './config/db.js';
import { config } from './config/config.js';
import cron from 'node-cron';
import { runAllCronJobs } from './services/cron.service.js';
import { initTelegramBot } from './services/telegram.service.js';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const port = process.env.PORT || config.port || 8080;

// Allow the host to swap out the legacy writer before taking the migration locks.
function maintenance(req, res) {
    const live = ['/', '/api/health'].includes(req.url.split('?')[0]);
    res.writeHead(live ? 200 : 503, {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '5'
    });
    res.end(JSON.stringify({ status: 'schema_pending' }));
}

const server = createServer(maintenance);

async function start() {
    await prisma.$connect();
    server.listen(port, '0.0.0.0');
    for (;;) {
        const [schema] = await prisma.$queryRaw`
            SELECT EXISTS (SELECT 1 FROM "_prisma_migrations"
              WHERE migration_name = '20261214000100_production_guards'
                AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS ready`;
        if (schema.ready) break;
        await delay(3000);
    }
    await prisma.journal.findFirst({ select: { id: true } });
    await prisma.country.findFirst({ select: { code: true } });
    server.off('request', maintenance).on('request', app);
    console.log('API ready on', port);
    if (process.env.TELEGRAM_BOT_TOKEN) initTelegramBot();
    if (process.env.EMBEDDED_CRON === 'true') {
        cron.schedule('0 0 * * *', () => runAllCronJobs().catch(error => console.error('Cron failed', error.message)));
    }
}

start().catch(error => {
    server.close();
    console.error('Startup failed', error.message);
    process.exitCode = 1;
    return prisma.$disconnect();
});
