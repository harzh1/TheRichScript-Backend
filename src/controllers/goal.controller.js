import prisma from '../config/db.js';
import { fund } from '../services/funding.service.js';
import { account, endpoint, money, post, requireValid, dateOf } from '../services/accounting.service.js';

export const getGoals = async (req, res) => {
    try {
        const goals = await prisma.goal.findMany({
            where: { userId: req.user.userId, deletedAt: null }
        });

        res.status(200).json({ success: true, data: goals });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};


async function loadGoal({ tx, userId }, id) {
    const goal = await tx.goal.findUnique({ where: { id, userId, deletedAt: null } });
    requireValid(goal, 'Goal not found', 404);
    return goal;
}

async function fields(ctx, { body: b, files }, old = {}) {
    const sourceAssetId = b.sourceAssetId === undefined ? old.sourceAssetId : b.sourceAssetId;
    const targetAssetId = b.targetAssetId === undefined ? old.targetAssetId : b.targetAssetId;
    const currency = b.currency || old.currency || ctx.currency;
    requireValid(await ctx.tx.currency.findUnique({ where: { code: currency } }), 'Unsupported currency');
    if (sourceAssetId) {
        const source = await account(ctx, sourceAssetId);
        const recurring = b.recurringAmount === undefined ? old.recurringAmount : b.recurringAmount;
        if (recurring && money(recurring, true).gt(0)) {
            requireValid(source.currency === currency, 'Automatic funding requires a source in goal currency');
        }
    }
    if (targetAssetId) {
        const target = await account(ctx, targetAssetId);
        requireValid(target.currency === currency && sourceAssetId !== targetAssetId,
            'Holding account must match goal currency and differ from source');
    }
    if (old.currentAmount?.gt(0)) requireValid(old.currency === currency && old.targetAssetId === targetAssetId,
        'Cannot change the holding account or currency of a funded goal', 409);
    const targetAmount = money(b.targetAmount ?? old.targetAmount);
    requireValid(targetAmount.gte(old.currentAmount || 0), 'Target below current funding');
    const imageUrls = b.imageUrls || files?.length ? [...(b.imageUrls || []), ...(files || []).map(f => f.path)] : old.imageUrls || [];
    return { name: b.name, sourceAssetId, targetAssetId, currency, targetAmount, imageUrls,
        expectedDate: b.expectedDate ? dateOf(b.expectedDate) : old.expectedDate, isPinned: b.isPinned,
        recurringAmount: b.recurringAmount, recurringFrequency: b.recurringFrequency || (b.recurringFrequency === undefined ? undefined : null) };
}

export const createGoal = endpoint(async (ctx, req) => {
    const goal = await ctx.tx.goal.create({ data: { userId: ctx.userId, ...await fields(ctx, req) } });
    const deposit = money(req.body.initialDeposit ?? 0, true);
    if (deposit.isZero()) return goal;
    return (await fund(ctx, goal, { assetId: req.body.assetId || goal.sourceAssetId, amount: deposit })).goal;
}, 201);

export const addFundsToGoal = endpoint(async (ctx, req) =>
    (await fund(ctx, await loadGoal(ctx, req.params.id), req.body)).goal);

export const updateGoal = endpoint(async (ctx, req) => {
    const goal = await loadGoal(ctx, req.params.id);
    return ctx.tx.goal.update({ where: { id: goal.id }, data: await fields(ctx, req, goal) });
});

export const deleteGoal = endpoint(async (ctx, { params, body }) => {
    const goal = await loadGoal(ctx, params.id);
    if (goal.currentAmount.gt(0)) {
        const asset = await account(ctx, body?.refundAssetId);
        const pool = !goal.targetAssetId;
        const holding = pool ? asset : await account(ctx, goal.targetAssetId);
        requireValid(holding.currency === goal.currency, 'Refund currency differs from goal currency');
        if (pool || holding.id !== asset.id) await post(ctx, {
            assetId: holding.id, toAssetId: pool ? null : asset.id, type: 'TRANSFER',
            amount: goal.currentAmount, description: 'Goal refund: ' + goal.name
        }, { goalId: goal.id, pool, refund: pool });
    }
    return ctx.tx.goal.update({ where: { id: goal.id }, data: { deletedAt: new Date(), currentAmount: 0 } });
});
