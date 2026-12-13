import prisma from '../config/db.js';
import jwt from 'jsonwebtoken';
import { config } from '../config/config.js';

export const protect = async (req, res, next) => {
    const authHeader = req.header('Authorization');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: 'Access denied. No token provided.' });
    }

    const token = authHeader.split(' ')[1];

    try {
        const decoded = jwt.verify(token, config.jwtSecret);
        if (typeof decoded.userId !== 'string' || !await prisma.user.findUnique({
            where: { id: decoded.userId, isActive: true, deletedAt: null }, select: { id: true }
        })) return res.status(401).json({ success: false, error: 'Inactive account' });
        req.user = decoded;
        next();
    } catch (error) {
        res.status(401).json({ success: false, error: 'Invalid or expired token.' });
    }
};