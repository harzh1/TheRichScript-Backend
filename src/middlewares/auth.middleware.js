import prisma from '../config/db.js';
import jwt from 'jsonwebtoken';
import { config } from '../config/config.js';

export const authenticated = async (req, res, next) => {
    const authHeader = req.header('Authorization');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: 'Access denied. No token provided.' });
    }

    const token = authHeader.slice(7);

    try {
        const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
        if (typeof decoded.userId !== 'string' || !Number.isInteger(decoded.exp)) return res.sendStatus(401);
        const account = await prisma.user.findUnique({
            where: { id: decoded.userId, isActive: true, deletedAt: null }, select: { id: true, role:true, authVersion:true }
        });
        if (!account || account.authVersion !== (decoded.authVersion ?? 0)) return res.status(401).json({ success: false, error: 'Inactive account' });
        req.user = {...decoded,role:account.role};
        next();
    } catch (error) {
        res.status(401).json({ success: false, error: 'Invalid or expired token.' });
    }
};

export const protect = (req,res,next) => authenticated(req,res,() =>
    req.user.role === 'USER' ? next() : res.sendStatus(403));
