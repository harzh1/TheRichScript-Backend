import { positive, nonnegative, rate } from './money.js';
import { z } from 'zod';

const imageUrlsSchema = z.preprocess(
  (value) => {
    if (value === undefined || value === null || value === '') return undefined;
    return Array.isArray(value) ? value : [value];
  },
  z.array(z.string().url()).optional()
);

export const createGoalSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'Goal name is required'),
    targetAmount: positive,
    expectedDate: z.string().min(1, 'Expected date is required'),
    initialDeposit: nonnegative.optional().nullable(),
    assetId: z.string().uuid('Invalid Asset ID').optional().nullable(),
    isPinned: z.preprocess(val => val === 'true' || val === true, z.boolean()).optional(),
    recurringAmount: nonnegative.optional().nullable(),
    recurringFrequency: z.enum(['DAILY','WEEKLY','MONTHLY','YEARLY']).optional().nullable(),
    currency: z.string().length(3, 'Currency must be a 3-letter ISO code').toUpperCase().optional(),
    sourceAssetId: z.string().uuid('Invalid Asset ID').optional().nullable(),
    targetAssetId: z.string().uuid('Invalid Target Asset ID').optional().nullable(),
    imageUrls: imageUrlsSchema
  }).passthrough()
});

export const updateGoalSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid Goal ID')
  }),
  body: z.object({
    name: z.string().min(1).optional(),
    targetAmount: positive.optional(),
    currency: z.string().length(3, 'Currency must be a 3-letter ISO code').toUpperCase().optional(),
    expectedDate: z.string().optional(),
    isPinned: z.preprocess(val => val === 'true' || val === true, z.boolean()).optional(),
    recurringAmount: nonnegative.optional().nullable(),
    recurringFrequency: z.enum(['DAILY','WEEKLY','MONTHLY','YEARLY']).optional().nullable(),
    sourceAssetId: z.string().uuid('Invalid Asset ID').optional().nullable(),
    targetAssetId: z.string().uuid('Invalid Target Asset ID').optional().nullable(),
    imageUrls: imageUrlsSchema
  })
});

export const fundGoalSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid Goal ID')
  }),
  body: z.object({
    amount: positive,
    assetId: z.string().uuid('Invalid Asset ID'),
    destinationAmount: positive.optional(),
    exchangeRate: rate.optional()
  })
});

export const goalIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid Goal ID')
  })
});
