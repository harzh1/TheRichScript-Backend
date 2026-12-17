import prisma from '../config/db.js';
import { endpoint } from '../services/accounting.service.js';
import * as actions from '../services/plan.service.js';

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

export const createPlan = endpoint(actions.save, 201);
export const updatePlan = endpoint(actions.save);
export const deletePlan = endpoint(({ tx, userId }, { params }) =>
    tx.plannedExpense.delete({ where: { id: params.id, userId } }));
