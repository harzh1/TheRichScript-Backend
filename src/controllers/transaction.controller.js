import prisma from '../config/db.js';
import { endpoint } from '../services/accounting.service.js';
import * as actions from '../services/transaction.service.js';

export const getTransactions = async (req, res) => {
    try {
        const { category, type, startDate, endDate, page = 1, limit = 30, search } = req.query;

        const filters = { userId: req.user.userId, deletedAt: null };
        
        if (category && category !== 'ALL') {
            filters.category = { name: category.toUpperCase() };
        }
        if (type && type !== 'ALL') {
            filters.type = type.toUpperCase();
        }
        if (startDate || endDate) {
            filters.date = {};
            if (startDate) filters.date.gte = new Date(startDate);
            if (endDate) filters.date.lte = new Date(endDate);
        }
        if (search && search.trim()) {
            const query = search.trim();
            filters.OR = [
                { description: { contains: query, mode: 'insensitive' } },
                { category: { name: { contains: query, mode: 'insensitive' } } }
            ];
        }

        const parsedPage = Math.max(1, parseInt(page) || 1);
        const parsedLimit = Math.min(200, Math.max(1, parseInt(limit) || 30));
        const skip = (parsedPage - 1) * parsedLimit;
        const take = parsedLimit;

        const [transactions, total] = await Promise.all([
            prisma.transaction.findMany({
                where: filters,
                include: {
                    category: true,
                    incomeSource: true
                },
                orderBy: [
                    { date: 'desc' },
                    { createdAt: 'desc' }
                ],
                skip,
                take
            }),
            prisma.transaction.count({ where: filters })
        ]);

        // Flatten category & incomeSource objects for frontend compatibility
        const flatTransactions = transactions.map(tx => ({
            ...tx,
            category: tx.category ? tx.category.name : '',
            categoryId: tx.categoryId,
            incomeSource: tx.incomeSource ? tx.incomeSource.name : null,
            incomeSourceId: tx.incomeSourceId
        }));

        res.status(200).json({ 
            success: true, 
            data: flatTransactions,
            meta: {
                total,
                page: parsedPage,
                limit: parsedLimit,
                totalPages: Math.ceil(total / take),
                hasMore: (skip + flatTransactions.length) < total
            }
        });
    } catch (error) {
        console.error('Error fetching transactions:', error);
        res.status(500).json({ success: false, error: error.message });
    }
};

export const createTransaction = endpoint(actions.createTransaction, 201);
export const updateTransaction = endpoint(actions.updateTransaction);
export const deleteTransaction = endpoint(actions.deleteTransaction);
