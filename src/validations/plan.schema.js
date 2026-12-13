import { positive } from './money.js';
import { z } from 'zod';

export const createPlanSchema = z.object({
  body: z.object({
    assetId: z.string().uuid('Invalid Asset ID'),
    targetAssetId: z.string().uuid('Invalid Target Asset ID').optional().nullable(),
    name: z.string().min(1, 'Plan name is required'),
    category: z.string().min(1, 'Category is required'),
    amount: positive,
    type: z.enum(['MANUAL', 'RECURRING'], { required_error: 'Type must be MANUAL or RECURRING' }),
    txType: z.enum(['EXPENSE', 'INCOME', 'TRANSFER']).optional().nullable(),
    frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']).optional().nullable(),
    nextDueDate: z.string().optional().nullable()
  }).refine(data => {
    if (data.type === 'RECURRING' && (!data.frequency || !data.nextDueDate)) {
      return false;
    }
    return true;
  }, {
    message: "Recurring plans require frequency and next due date",
    path: ["frequency"]
  })
});

export const planIdParamSchema = z.object({
  params: z.object({
    id: z.string().uuid('Invalid Plan ID')
  })
});

export const updatePlanSchema = planIdParamSchema.extend({
    body: z.object(createPlanSchema.shape.body.shape).partial()
});
