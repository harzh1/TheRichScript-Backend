import { release } from './release.js';
import referenceRoutes from './routes/reference.routes.js';
import prisma from './config/db.js';
import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth.routes.js';
import assetRoutes from './routes/asset.routes.js';
import transactionRoutes from './routes/transaction.routes.js';
import categoryRoutes from './routes/category.routes.js';
import planRoutes from './routes/plan.routes.js';
import goalRoutes from './routes/goal.routes.js';
import debtRoutes from './routes/debt.routes.js';
import incomeSourceRoutes from './routes/incomeSource.routes.js';
import analyticsRoutes from './routes/analytics.routes.js';
import userRoutes from './routes/user.routes.js';
import cronRoutes from './routes/cron.routes.js';
import contactRoutes from './routes/contact.routes.js';
import notificationRoutes from './routes/notification.routes.js';

const app = express();

// Keep one stable Express request listener even on instrumented Azure hosts.
app.use((req, res, next) => {
    const status = app.locals.startupStatus;
    if (!status) return next();
    const live = req.path === '/' || req.path === '/api/health';
    res.set({ 'Cache-Control': 'no-store', 'Retry-After': '5' });
    res.status(live ? 200 : 503).json({ status });
});

app.use(cors({
    origin: [
        'http://localhost:5173',
        'http://localhost:5174',
        'http://localhost:3000',
        'https://therichscript-frontend.onrender.com'
    ],
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key']
}));
// Connect is opt-in. No new routes, tokens or database dependencies on existing installations.
if (process.env.CONNECT_ORIGIN) {
    const { connectRouter } = await import('./connect/server.js');
    const { connectReady } = await import('./connect/security.js');
    app.locals.connectReady = connectReady;
    app.use(connectRouter(process.env.CONNECT_ORIGIN, JSON.parse(process.env.CONNECT_CLIENTS || '[]')));
}

app.use(express.json());

app.get('/api/ready', async (req, res) => {
    try {
        await prisma.journal.findFirst({ select: { id: true } });
        if (app.locals.connectReady && !await app.locals.connectReady())
            return res.status(503).json({status:'connect_migrations_pending'});
        res.json({ status: 'ready', connect: Boolean(app.locals.connectReady), release });
    } catch {
        res.status(503).json({ status: 'unavailable' });
    }
});

app.get('/', (req, res) => {
    res.json({ success: true, status: 'online', service: 'TheRichScript Backend API', timestamp: new Date().toISOString() });
});

app.get('/api/health', (req, res) => {
    res.json({ status: 'healthy', uptime: process.uptime() });
});

import adminRoutes from './admin/routes.js';
app.use('/api/admin', adminRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/assets', assetRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/income-sources', incomeSourceRoutes);
app.use('/api/plans', planRoutes);
app.use('/api/goals', goalRoutes);
app.use('/api/debts', debtRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/user', userRoutes);
app.use('/api/cron', cronRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api', referenceRoutes);

app.use((err, req, res, next) => {
    console.error('[Global Error]', err.stack);
    res.status(500).json({ success: false, error: 'Internal Server Error' });
});

export default app;
