import { z } from 'zod';

function decimal(pattern) {
    return z.union([z.string(), z.number().finite()]).transform(String)
        .pipe(z.string().regex(pattern, 'Amount outside supported precision'));
}
export const nonnegative = decimal(/^\d{1,15}(?:\.\d{1,4})?$/);
export const positive = nonnegative.refine(s => /[1-9]/.test(s), 'Amount must be positive');
export const rate = decimal(/^\d{1,13}(?:\.\d{1,6})?$/).refine(s => /[1-9]/.test(s), 'Rate must be positive');
