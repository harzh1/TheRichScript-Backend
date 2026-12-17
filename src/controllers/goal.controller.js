import prisma from '../config/db.js';
import { endpoint } from '../services/accounting.service.js';
import * as actions from '../services/goal.service.js';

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

export const createGoal = endpoint(actions.createGoal, 201);
export const addFundsToGoal = endpoint(actions.addFundsToGoal);
export const updateGoal = endpoint(actions.updateGoal);
export const deleteGoal = endpoint(actions.deleteGoal);
