import prisma from '../config/db.js';
import { endpoint, post } from '../services/accounting.service.js';
import * as actions from '../services/asset.service.js';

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

export const createAsset = endpoint(actions.createAsset, 201);
export const updateAsset = endpoint(actions.updateAsset);
export const deleteAsset = endpoint(actions.deleteAsset);

export const transferAsset = endpoint((ctx, { body }) => post(ctx, {
    ...body, assetId: body.fromAssetId, type: 'TRANSFER', targetAmount: body.destinationAmount,
    description: body.description || 'Asset transfer'
}));
