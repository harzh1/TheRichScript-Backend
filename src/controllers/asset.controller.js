import prisma from '../config/db.js';
import { account, adjust, endpoint, post, requireValid } from '../services/accounting.service.js';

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

export const getAssets = async (req, res) => {
    try {
        const assets = await prisma.asset.findMany({
            where: { userId: req.user.userId, deletedAt: null },
            include: { assetType: true }
        });

        // Flatten type for frontend compatibility
        const flatAssets = assets.map(asset => ({
            ...asset,
            type: asset.assetType.name,
            typeId: asset.typeId
        }));

        res.status(200).json({ success: true, data: flatAssets });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};


async function showAsset(tx, id) {
    const asset = await tx.asset.findUnique({ where: { id }, include: { assetType: true } });
    return { ...asset, type: asset.assetType.name };
}

export const createAsset = endpoint(async (ctx, { body }) => {
    const { tx, userId } = ctx;
    const currency = body.currency || ctx.currency;
    requireValid(await ctx.tx.currency.findUnique({ where: { code: currency } }), 'Unsupported currency');
    const typeId = await resolveAssetTypeId(tx, userId, body.type);
    const asset = await tx.asset.create({ data: {
        userId, name: body.name, typeId, currency, quantity: body.quantity, value: 0
    } });
    await adjust(ctx, asset, body.value, 'OPENING');
    return showAsset(tx, asset.id);
}, 201);

export const updateAsset = endpoint(async (ctx, { params, body }) => {
    const asset = await account(ctx, params.id);
    requireValid(!body.currency || body.currency === asset.currency, 'Asset currency is fixed', 409);
    const typeId = body.type ? await resolveAssetTypeId(ctx.tx, ctx.userId, body.type) : undefined;
    await ctx.tx.asset.update({ where: { id: asset.id }, data: { name: body.name, quantity: body.quantity, typeId } });
    if (body.value !== undefined) await adjust(ctx, asset, body.value);
    return showAsset(ctx.tx, asset.id);
});

export const deleteAsset = endpoint(async (ctx, { params }) => {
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
});
export const getAssetTypes = async (req, res) => {
    try {
        const types = await prisma.userAssetType.findMany({
            where: { userId: req.user.userId },
            orderBy: { name: 'asc' }
        });
        res.status(200).json({ success: true, data: types.map(t => t.name) });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

export const transferAsset = endpoint((ctx, { body }) => post(ctx, {
    ...body, assetId: body.fromAssetId, type: 'TRANSFER', targetAmount: body.destinationAmount,
    description: body.description || 'Asset transfer'
}));
