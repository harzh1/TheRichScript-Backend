import prisma from '../config/db.js';
import { resolveCategoryId } from './category.controller.js';
import { account, dateOf, endpoint, money, requireValid } from '../services/accounting.service.js';

export const getPlans = async (req, res) => {
    try {
        const plans = await prisma.plannedExpense.findMany({
            where: { userId: req.user.userId },
            include: { category: true, asset: true, targetAsset: true }
        });

        // Flatten category and asset names for frontend compatibility
        const flatPlans = plans.map(plan => ({
            ...plan,
            category: plan.category.name,
            categoryId: plan.categoryId,
            sourceAssetName: plan.asset?.name || null,
            targetAssetName: plan.targetAsset?.name || null
        }));

        res.status(200).json({ success: true, data: flatPlans });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};


async function save(ctx, { params, body }) {
    const { tx, userId } = ctx;
    const old = params.id ? await tx.plannedExpense.findUnique({ where: { id: params.id, userId } }) : {};
    requireValid(old, 'Plan not found', 404);
    const b = { ...old, ...body };
    const asset = await account(ctx, b.assetId);
    if (b.targetAssetId) {
        await account(ctx, b.targetAssetId);
        requireValid(b.targetAssetId !== asset.id && b.txType !== 'INCOME', 'Invalid plan target');
    }
    requireValid(b.txType !== 'TRANSFER' || b.targetAssetId, 'Transfer destination required');
    requireValid(b.type !== 'RECURRING' || (b.frequency && b.nextDueDate), 'Frequency and due date required');
    const data = {
        userId, assetId: asset.id, currency: asset.currency, targetAssetId: b.targetAssetId,
        categoryId: body.category ? await resolveCategoryId(tx, userId, body.category) : old.categoryId,
        name: b.name, type: b.type, txType: b.targetAssetId ? 'TRANSFER' : b.txType || 'EXPENSE',
        frequency: b.frequency, nextDueDate: b.nextDueDate ? dateOf(b.nextDueDate) : null, amount: money(b.amount)
    };
    const include = { category: true, asset: true, targetAsset: true };
    const plan = old.id ? await tx.plannedExpense.update({ where: { id: old.id }, data, include })
        : await tx.plannedExpense.create({ data, include });
    return { ...plan, category: plan.category.name, sourceAssetName: plan.asset.name, targetAssetName: plan.targetAsset?.name || null };
}

export const createPlan = endpoint(save, 201);
export const updatePlan = endpoint(save);
export const deletePlan = endpoint(({ tx, userId }, { params }) =>
    tx.plannedExpense.delete({ where: { id: params.id, userId } }));
