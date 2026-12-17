import app from './app.js';
import prisma from './config/db.js';
import { config } from './config/config.js';
import cron from 'node-cron';
import { runAllCronJobs } from './services/cron.service.js';
import { initTelegramBot } from './services/telegram.service.js';
import { setTimeout as delay } from 'node:timers/promises';

const port = process.env.PORT || config.port || 8080;

// Allow the host to swap out the legacy writer before taking the migration locks.
async function start() {
    app.locals.startupStatus = 'schema_pending';
    app.listen(port, process.env.BIND_ADDRESS || '0.0.0.0');
    while (app.locals.startupStatus) {
        try {
            const [schema] = await prisma.$queryRaw`
                SELECT EXISTS (SELECT 1 FROM "_prisma_migrations"
                  WHERE migration_name = '20261214000100_production_guards'
                    AND finished_at IS NOT NULL AND rolled_back_at IS NULL) AS ready`;
            if (schema.ready) {
                await prisma.journal.findFirst({ select: { id: true } });
                await prisma.country.findFirst({ select: { code: true } });
                app.locals.startupStatus = null;
                break;
            }
            app.locals.startupStatus = 'schema_pending';
        } catch (error) {
            if (app.locals.startupStatus !== 'unavailable') {
                console.error('Database startup check failed', error.code || error.name);
            }
            app.locals.startupStatus = 'unavailable';
        }
        await delay(3000);
    }
    console.log('API ready on', port);
    if (process.env.TELEGRAM_BOT_TOKEN) initTelegramBot();
    if (process.env.EMBEDDED_CRON === 'true') {
        if (process.env.CONNECT_ORIGIN) {
            const { maintain } = await import('./scripts/connect-maintenance.js');
            cron.schedule('15 3 * * *', () => maintain(prisma,Number(process.env.CONNECT_RETENTION_DAYS || 90))
                .catch(error => console.error('Connect cleanup failed',error.code || error.name)),{timezone:'UTC'});
        }
        cron.schedule('0 0 * * *', () => runAllCronJobs().catch(error => console.error('Cron failed', error.message)));
    }
}

start().catch(error => {
    console.error('Startup failed', error.message);
    process.exitCode = 1;
    return prisma.$disconnect();
});
