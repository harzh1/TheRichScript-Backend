import { resolveCategoryId, resolveIncomeSourceId } from './classification.service.js';
import { post, reverse, requireValid, dateOf } from './accounting.service.js';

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

export const createTransaction = async (ctx, req) => {
    const t = await post(ctx, { ...req.body, ...await details(ctx, req) });
    return display(ctx, t.id);
};

async function current({ tx, userId }, id) {
    const t = await tx.transaction.findUnique({ where: { id, userId, deletedAt: null } });
    requireValid(t, 'Transaction not found', 404);
    return t;
}

function standalone(t) {
    requireValid(!t.linkedDebtId && !t.goalId, 'Linked records must be managed through the debt or goal', 409);
}

export const updateTransaction = async (ctx, req) => {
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
};

export const deleteTransaction = async (ctx, req) => {
    const old = await current(ctx, req.params.id);
    standalone(old);
    await reverse(ctx, old.id);
    await ctx.tx.transaction.update({ where: { id: old.id }, data: { deletedAt: new Date() } });
    return { id: old.id };
};
