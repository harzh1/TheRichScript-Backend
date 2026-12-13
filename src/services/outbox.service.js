import prisma from '../config/db.js';

// Deliver an in-app notification and acknowledge its event in the same commit.
// Concurrent workers skip leased rows. A crash rolls both changes back.
export async function deliverNotifications(userId = null, limit = 100) {
    for (let i = 0; i < limit; i++) {
        const found = await prisma.$transaction(async tx => {
            const [event] = await tx.$queryRaw`
                SELECT id, payload FROM "OutboxEvent"
                WHERE "deliveredAt" IS NULL AND "availableAt" <= now() AT TIME ZONE 'UTC'
                  AND (${userId}::text IS NULL OR payload->>'userId'=${userId}::text)
                ORDER BY "availableAt", id LIMIT 1 FOR UPDATE SKIP LOCKED`;
            if (!event) return false;
            const { userId: owner, kind, scheduleId, transactionId } = event.payload;
            await tx.notification.create({ data: {
                userId: owner, type: 'SYSTEM', title: kind === 'GOAL' ? 'Goal funded' : 'Plan processed',
                message: 'Your scheduled transaction was recorded.', metadata: { scheduleId, transactionId }
            } });
            await tx.outboxEvent.update({ where: { id: event.id },
                data: { deliveredAt: new Date(), attempts: { increment: 1 } } });
            return true;
        });
        if (!found) return i;
    }
    return limit;
}
