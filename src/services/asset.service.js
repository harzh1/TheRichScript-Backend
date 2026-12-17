import { account, adjust, post, requireValid } from './accounting.service.js';

/**
 * Helper: Resolves an asset type name to its UserAssetType id,
 * creating the UserAssetType if it doesn't exist.
 */
const resolveAssetTypeId = async (tx, userId, typeName) => {
    const existing = await tx.userAssetType.findUnique({
        where: { userId_name: { userId, name: typeName } }
    });

    if (existing) return existing.id;

    const created = await tx.userAssetType.create({
        data: { userId, name: typeName }
    });

    return created.id;
};

async function showAsset(tx, id) {
    const asset = await tx.asset.findUnique({ where: { id }, include: { assetType: true } });
    return { ...asset, type: asset.assetType.name };
}

export const createAsset = async (ctx, { body }) => {
    const { tx, userId } = ctx;
    const currency = body.currency || ctx.currency;
    requireValid(await ctx.tx.currency.findUnique({ where: { code: currency } }), 'Unsupported currency');
    const typeId = await resolveAssetTypeId(tx, userId, body.type);
    const asset = await tx.asset.create({ data: {
        userId, name: body.name, typeId, currency, quantity: body.quantity, value: 0
    } });
    await adjust(ctx, asset, body.value, 'OPENING');
    return showAsset(tx, asset.id);
};

export const updateAsset = async (ctx, { params, body }) => {
    const asset = await account(ctx, params.id);
    requireValid(!body.currency || body.currency === asset.currency, 'Asset currency is fixed', 409);
    const typeId = body.type ? await resolveAssetTypeId(ctx.tx, ctx.userId, body.type) : undefined;
    await ctx.tx.asset.update({ where: { id: asset.id }, data: { name: body.name, quantity: body.quantity, typeId } });
    if (body.value !== undefined) await adjust(ctx, asset, body.value);
    return showAsset(ctx.tx, asset.id);
};

export const deleteAsset = async (ctx, { params }) => {
    const asset = await account(ctx, params.id);
    requireValid(asset.value.isZero(), 'Transfer or adjust the remaining balance before archiving', 409);
    const id = asset.id;
    const refs = await Promise.all([
        ctx.tx.goal.count({ where: { deletedAt: null, OR: [{ sourceAssetId: id }, { targetAssetId: id }] } }),
        ctx.tx.plannedExpense.count({ where: { OR: [{ assetId: id }, { targetAssetId: id }] } }),
        ctx.tx.debt.count({ where: { assetId: id, status: 'ACTIVE' } })
    ]);
    requireValid(!refs.some(Boolean), 'Asset is in use', 409);
    await ctx.tx.incomeSource.updateMany({ where: { defaultAssetId: id }, data: { defaultAssetId: null } });
    await ctx.tx.asset.update({ where: { id }, data: { deletedAt: new Date() } });
    return { id };
};
