import { resolveCategoryId } from './classification.service.js';
import { account, dateOf, money, requireValid } from './accounting.service.js';

export async function save(ctx, { params, body }) {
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
