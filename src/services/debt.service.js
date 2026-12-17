import { account, money, post, requireValid, dateOf } from './accounting.service.js';

async function loadDebt({ tx, userId }, id) {
    const debt = await tx.debt.findUnique({ where: { id, userId, deletedAt: null } });
    requireValid(debt, 'Debt not found', 404);
    return debt;
}

function metadata(b) {
    return { personName: b.person || b.personName, contactId: b.contactId, notes: b.notes,
        dueDate: b.dueDate === undefined ? undefined : b.dueDate ? dateOf(b.dueDate) : null };
}

async function bookDebt(ctx, debt, b, opening) {
    const lent = debt.type === 'LENT';
    const label = opening ? (lent ? 'Lent to ' : 'Borrowed from ') : (lent ? 'Repayment from ' : 'Repayment to ');
    await post(ctx, {
        assetId: b.assetId, amount: b.amount, currency: debt.currency, exchangeRate: b.exchangeRate,
        targetAmount: b.settleAssetAmount, type: lent === opening ? 'EXPENSE' : 'INCOME',
        description: label + debt.personName
    }, { debtId: debt.id, debtAction: opening ? 'CREATE' : debt.status === 'SETTLED' ? 'SETTLE' : 'PARTIAL_PAYMENT',
        counter: lent ? 'RECEIVABLE' : 'PAYABLE' });
    return debt;
}

export const createDebt = async (ctx, { body }) => {
    const asset = await account(ctx, body.assetId);
    const debt = await ctx.tx.debt.create({ data: {
        userId: ctx.userId, assetId: asset.id, type: body.type, amount: money(body.amount),
        currency: body.currency || asset.currency, ...metadata(body)
    } });
    return bookDebt(ctx, debt, body, true);
};

export const settleDebt = async (ctx, { body, params }) => {
    const debt = await loadDebt(ctx, params.id);
    requireValid(debt.status === 'ACTIVE', 'Debt is closed', 409);
    const settledAmount = money(body.amount).plus(debt.settledAmount);
    requireValid(settledAmount.lte(debt.amount), 'Settlement exceeds outstanding debt');
    const updated = await ctx.tx.debt.update({ where: { id: debt.id },
        data: { settledAmount, status: settledAmount.eq(debt.amount) ? 'SETTLED' : 'ACTIVE' } });
    return bookDebt(ctx, updated, body, false);
};

export const writeOffDebt = async (ctx, { params }) => {
    const debt = await loadDebt(ctx, params.id);
    requireValid(debt.status === 'ACTIVE', 'Debt is closed', 409);
    await ctx.tx.auditLog.create({ data: { userId: ctx.userId, entityType: 'Debt', entityId: debt.id,
        action: 'UPDATE', newValues: { status: 'EXPIRED' } } });
    return ctx.tx.debt.update({ where: { id: debt.id }, data: { status: 'EXPIRED' } });
};

export const updateDebt = async (ctx, { params, body }) => {
    const debt = await loadDebt(ctx, params.id);
    requireValid(['type','assetId','currency'].every(k => body[k] === undefined || body[k] === debt[k])
        && (body.amount === undefined || debt.amount.eq(body.amount)), 'Posted debt terms cannot be changed', 409);
    return ctx.tx.debt.update({ where: { id: debt.id }, data: metadata(body) });
};
