/**
 * Zod schemas for /api/fixed-assets — mirrors CreateAssetInput and the
 * depreciate action body (lib/services/fixedAssets.ts).
 */
import { z } from 'zod';
import { zDate, zMoney, zUuid } from './helpers';

export const createAssetSchema = z.object({
  name: z
    .string({ required_error: 'Missing required field: name' })
    .min(1, 'name is required')
    .describe('Name of the asset, such as "Delivery van".'),
  cost: zMoney.describe('What the asset cost, as decimal text above zero such as "12000.00".'),
  salvageValue: zMoney
    .nullish()
    .describe('What it is expected to be worth at the end of its useful life, as decimal text below cost; leave out for "0.00".'),
  /** The route historically coerced (Number(body.usefulLifeMonths)); keep that. */
  usefulLifeMonths: z.coerce
    .number({ invalid_type_error: 'usefulLifeMonths must be a number' })
    .int('usefulLifeMonths must be an integer')
    .positive('usefulLifeMonths must be positive')
    .describe('Useful life in whole months, such as 60 for five years; straight-line depreciation spreads cost less salvage over it.'),
  placedInService: zDate.describe('Date the asset was placed in service, YYYY-MM-DD; depreciation runs monthly from it.'),
  depreciationExpenseAccountId: zUuid
    .nullish()
    .describe('Id of the expense account (chart of accounts) depreciation posts to; leave out for Depreciation Expense (6800).'),
  accumulatedDepreciationAccountId: zUuid
    .nullish()
    .describe('Id of the accumulated depreciation account (chart of accounts) depreciation is credited to; leave out for Accumulated Depreciation (1590).'),
  assetAccountId: zUuid
    .nullish()
    .describe('Id of the fixed asset account (chart of accounts) the asset is kept in, for reference; leave out for none. Adding the asset posts no entry.'),
});
export type CreateAssetBody = z.infer<typeof createAssetSchema>;

/** PATCH /api/fixed-assets/:id — mirrors UpdateAssetInput; only the fields sent change. */
export const updateAssetSchema = z.object({
  name: z.string().trim().min(1, 'name is required').optional().describe('New name of the asset; leave out to keep it.'),
  cost: zMoney
    .optional()
    .describe('New cost as decimal text above zero; leave out to keep it. Refused once depreciation of the asset is posted.'),
  salvageValue: zMoney
    .nullish()
    .describe('New salvage value as decimal text below cost (null for "0.00"); leave out to keep it. Refused once depreciation is posted.'),
  usefulLifeMonths: z.coerce
    .number({ invalid_type_error: 'usefulLifeMonths must be a number' })
    .int('usefulLifeMonths must be an integer')
    .positive('usefulLifeMonths must be positive')
    .optional()
    .describe('New useful life in whole months; leave out to keep it. Refused once depreciation is posted.'),
  placedInService: zDate
    .optional()
    .describe('New in-service date, YYYY-MM-DD; leave out to keep it. Refused once depreciation is posted.'),
  depreciationExpenseAccountId: zUuid
    .nullish()
    .describe('Id of the expense account later depreciation posts to (null for Depreciation Expense, 6800); leave out to keep it.'),
  accumulatedDepreciationAccountId: zUuid
    .nullish()
    .describe('Id of the account later depreciation is credited to (null for Accumulated Depreciation, 1590); leave out to keep it.'),
  assetAccountId: zUuid
    .nullish()
    .describe('Id of the fixed asset account the asset is kept in, for reference (null for none); leave out to keep it.'),
  /** Only `true`: making an asset inactive is the DELETE (it needs the right to delete). */
  isActive: z
    .literal(true)
    .optional()
    .describe('Send true to make an inactive asset active again. To make an asset inactive, use DELETE instead.'),
});
export type UpdateAssetBody = z.infer<typeof updateAssetSchema>;

/** POST /api/fixed-assets/:id — { action: 'depreciate', date } or { action: 'dispose', ... }. */
export const fixedAssetActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z
      .literal('depreciate')
      .describe('depreciate: post one month of straight-line depreciation (never past cost less salvage).'),
    date: zDate.describe('Date of the depreciation entry, YYYY-MM-DD.'),
  }),
  z.object({
    action: z
      .literal('dispose')
      .describe('dispose: sell or retire the fixed asset, posting proceeds, accumulated depreciation removal, cost removal, and gain/loss to the GL.'),
    date: zDate.describe('Disposal / sale date, YYYY-MM-DD.'),
    saleProceeds: zMoney
      .nullish()
      .describe('Sale proceeds received (0 or omitted for scrap/retirement).'),
    depositAccountId: zUuid
      .nullish()
      .describe('Bank or cash account receiving sale proceeds (required when saleProceeds > 0).'),
    assetAccountId: zUuid
      .nullish()
      .describe('Fixed asset cost account credited on disposal (defaults to asset.assetAccountId or 1500).'),
    accumulatedDepreciationAccountId: zUuid
      .nullish()
      .describe('Accumulated depreciation account debited on disposal (defaults to asset.accumulatedDepreciationAccountId or 1590).'),
    gainLossAccountId: zUuid
      .nullish()
      .describe('Income or expense account for gain/loss on disposal (defaults to Gain/Loss on Disposal of Assets).'),
    memo: z.string().max(255).nullish().describe('Optional disposal memo.'),
  }),
]);
export type FixedAssetActionBody = z.infer<typeof fixedAssetActionSchema>;
