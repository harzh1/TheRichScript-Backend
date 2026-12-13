import prisma from '../config/db.js';
import { resolveCategoryId } from './category.controller.js';
import { resolveIncomeSourceId } from './incomeSource.controller.js';
import { endpoint, post, reverse, requireValid, dateOf } from '../services/accounting.service.js';

export const getTransactions = async (req, res) => {
    try {
        const { category, type, startDate, endDate, page = 1, limit = 30, search } = req.query;

        const filters = { userId: req.user.userId, deletedAt: null };
        
        if (category && category !== 'ALL') {
            filters.category = { name: category.toUpperCase() };
        }
        if (type && type !== 'ALL') {
            filters.type = type.toUpperCase();
        }
        if (startDate || endDate) {
            filters.date = {};
            if (startDate) filters.date.gte = new Date(startDate);
            if (endDate) filters.date.lte = new Date(endDate);
        }
        if (search && search.trim()) {
            const query = search.trim();
            filters.OR = [
                { description: { contains: query, mode: 'insensitive' } },
                { category: { name: { contains: query, mode: 'insensitive' } } }
            ];
        }

        const parsedPage = Math.max(1, parseInt(page) || 1);
        const parsedLimit = Math.min(200, Math.max(1, parseInt(limit) || 30));
        const skip = (parsedPage - 1) * parsedLimit;
        const take = parsedLimit;

        const [transactions, total] = await Promise.all([
            prisma.transaction.findMany({
                where: filters,
                include: {
                    category: true,
                    incomeSource: true
                },
                orderBy: [
                    { date: 'desc' },
                    { createdAt: 'desc' }
                ],
                skip,
                take
            }),
            prisma.transaction.count({ where: filters })
        ]);

        // Flatten category & incomeSource objects for frontend compatibility
        const flatTransactions = transactions.map(tx => ({
            ...tx,
            category: tx.category ? tx.category.name : '',
            categoryId: tx.categoryId,
            incomeSource: tx.incomeSource ? tx.incomeSource.name : null,
            incomeSourceId: tx.incomeSourceId
        }));

        res.status(200).json({ 
            success: true, 
            data: flatTransactions,
            meta: {
                total,
                page: parsedPage,
                limit: parsedLimit,
                totalPages: Math.ceil(total / take),
                hasMore: (skip + flatTransactions.length) < total
            }
        });
    } catch (error) {
        console.error('Error fetching transactions:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};


async function display({ tx, userId }, id) {
    const t = await tx.transaction.findUnique({ where: { id, userId }, include: { category: true, incomeSource: true } });
    return { ...t, category: t.category?.name || '', incomeSource: t.incomeSource?.name || null };
}

async function details({ tx, userId }, req, old = {}) {
    const b = req.body;
    const categoryId = b.category === undefined ? old.categoryId
        : b.category ? await resolveCategoryId(tx, userId, b.category) : null;
    const incomeSourceId = !old.linkedDebtId && (b.type || old.type) === 'INCOME'
        ? await resolveIncomeSourceId(tx, userId, b.incomeSourceId || b.incomeSource || old.incomeSourceId) : null;
    return { categoryId, incomeSourceId, description: b.description,
        receiptImageUrl: req.file?.path ?? b.receiptImageUrl, date: b.date === undefined ? old.date : dateOf(b.date) };
}

export const createTransaction = endpoint(async (ctx, req) => {
    const t = await post(ctx, { ...req.body, ...await details(ctx, req) });
    return display(ctx, t.id);
}, 201);

async function current({ tx, userId }, id) {
    const t = await tx.transaction.findUnique({ where: { id, userId, deletedAt: null } });
    requireValid(t, 'Transaction not found', 404);
    return t;
}

function standalone(t) {
    requireValid(!t.linkedDebtId && !t.goalId, 'Linked records must be managed through the debt or goal', 409);
}

export const updateTransaction = endpoint(async (ctx, req) => {
    const old = await current(ctx, req.params.id);
    const b = req.body;
    const data = await details(ctx, req, old);
    const changed = ['assetId','toAssetId','type','currency','amount','exchangeRate','targetAmount']
        .some(k => b[k] !== undefined && (old[k]?.eq && b[k] != null ? !old[k].eq(b[k]) : String(b[k]) !== String(old[k])));
    if (!changed) {
        await ctx.tx.auditLog.create({ data: { userId: ctx.userId, entityType: 'Transaction',
            entityId: old.id, action: 'UPDATE', newValues: { fields: Object.keys(b) } } });
        await ctx.tx.transaction.update({ where: { id: old.id }, data });
    } else {
        standalone(old);
        await reverse(ctx, old.id);
        const type = b.type || old.type;
        await post(ctx, { assetId: b.assetId || old.assetId, type, amount: b.amount ?? old.amount,
            toAssetId: type === 'TRANSFER' ? b.toAssetId ?? old.toAssetId : null,
            currency: b.currency ?? (b.assetId && b.assetId !== old.assetId ? undefined : old.currency),
            exchangeRate: b.exchangeRate, targetAmount: b.targetAmount, ...data }, { replaceId: old.id });
    }
    return display(ctx, old.id);
});

export const deleteTransaction = endpoint(async (ctx, req) => {
    const old = await current(ctx, req.params.id);
    standalone(old);
    await reverse(ctx, old.id);
    await ctx.tx.transaction.update({ where: { id: old.id }, data: { deletedAt: new Date() } });
    return { id: old.id };
});
