/**
 * Helper: Resolves a category name to its UserCategory id,
 * creating the UserCategory if it doesn't exist.
 * Used internally by other controllers (transactions, plans, etc.)
 */
export const resolveCategoryId = async (tx, userId, categoryName) => {
    const uppercaseName = categoryName.toUpperCase();
    const existing = await tx.userCategory.findUnique({
        where: { userId_name: { userId, name: uppercaseName } }
    });

    if (existing) return existing.id;

    const created = await tx.userCategory.create({
        data: { userId, name: uppercaseName }
    });

    return created.id;
};

/**
 * Helper to ensure a default "Others" income source exists for a user and return it.
 */
export async function getOrCreateDefaultIncomeSource(txOrPrisma, userId) {
    let defaultSource = await txOrPrisma.incomeSource.findFirst({
        where: { userId, name: { equals: 'Others', mode: 'insensitive' } }
    });

    if (!defaultSource) {
        defaultSource = await txOrPrisma.incomeSource.create({
            data: {
                userId,
                name: 'Others',
                type: 'ACTIVE',
                isFixed: false,
                description: 'Default income source for uncategorized inflows'
            }
        });
    }

    return defaultSource;
}

/**
 * Helper to resolve an incomeSourceId from either an ID or a Name.
 */
export async function resolveIncomeSourceId(txOrPrisma, userId, sourceIdOrName) {
    if (!sourceIdOrName) {
        const defaultSource = await getOrCreateDefaultIncomeSource(txOrPrisma, userId);
        return defaultSource.id;
    }

    // Try finding by direct ID first
    let source = await txOrPrisma.incomeSource.findFirst({
        where: { id: sourceIdOrName, userId }
    });

    if (source) return source.id;

    // Try finding by name
    source = await txOrPrisma.incomeSource.findFirst({
        where: { userId, name: { equals: sourceIdOrName.trim(), mode: 'insensitive' } }
    });

    if (source) return source.id;

    // Auto-create new income source if named
    const created = await txOrPrisma.incomeSource.create({
        data: {
            userId,
            name: sourceIdOrName.trim(),
            type: 'ACTIVE',
            isFixed: true
        }
    });

    return created.id;
}
