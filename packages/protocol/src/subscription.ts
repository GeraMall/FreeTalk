import { z } from 'zod';

export const SUBSCRIPTION_PLANS = ['basic', 'plus'] as const;
export const FILE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
export const TRLKA_PLUS_PRICE_RUB = 199;

export const planLimitsSchema = z.object({
  maxFileBytes: z
    .number()
    .int()
    .positive()
    .max(1024 * 1024 * 1024),
  maxScreenWidth: z.number().int().positive().max(2560),
  maxScreenHeight: z.number().int().positive().max(1440),
  maxScreenFps: z.number().int().positive().max(60),
});
export type PlanLimits = z.infer<typeof planLimitsSchema>;

export const PLAN_LIMITS: Readonly<Record<'basic' | 'plus', Readonly<PlanLimits>>> = {
  basic: {
    maxFileBytes: 20 * 1024 * 1024,
    maxScreenWidth: 1280,
    maxScreenHeight: 720,
    maxScreenFps: 30,
  },
  plus: {
    maxFileBytes: 1024 * 1024 * 1024,
    maxScreenWidth: 2560,
    maxScreenHeight: 1440,
    maxScreenFps: 60,
  },
};

export const accountSubscriptionSchema = z.object({
  subscription: z.object({
    plan: z.enum(SUBSCRIPTION_PLANS),
    displayName: z.enum(['Basic', 'Trlka Plus']),
    expiresAt: z.string().datetime().nullable(),
    lifetime: z.boolean().optional(),
    source: z.enum(['none', 'admin']),
    status: z.literal('active'),
  }),
  limits: planLimitsSchema,
  offer: z.object({
    name: z.literal('Trlka Plus'),
    priceRub: z.literal(TRLKA_PLUS_PRICE_RUB),
    period: z.literal('month'),
    checkoutAvailable: z.boolean(),
  }),
  uploads: z.object({
    chunkBytes: z.literal(FILE_UPLOAD_CHUNK_BYTES),
    resumableAvailable: z.boolean(),
  }),
});
export type AccountSubscription = z.infer<typeof accountSubscriptionSchema>;

export const fileUploadStatusSchema = z.object({
  id: z.string().uuid(),
  size: z.number().int().positive().max(PLAN_LIMITS.plus.maxFileBytes),
  offset: z.number().int().min(0).max(PLAN_LIMITS.plus.maxFileBytes),
  expiresAt: z.string().datetime(),
});
export type FileUploadStatus = z.infer<typeof fileUploadStatusSchema>;
