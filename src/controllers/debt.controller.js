import prisma from '../config/db.js';
import { endpoint } from '../services/accounting.service.js';
import * as actions from '../services/debt.service.js';

export const getDebts = async (req, res) => {
    try {
        const debts = await prisma.debt.findMany({
            where: { userId: req.user.userId, deletedAt: null }
        });
        res.status(200).json({ success: true, data: debts });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

export const createDebt = endpoint(actions.createDebt, 201);
export const settleDebt = endpoint(actions.settleDebt);
export const writeOffDebt = endpoint(actions.writeOffDebt);
export const updateDebt = endpoint(actions.updateDebt);
