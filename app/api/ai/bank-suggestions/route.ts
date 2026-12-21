/**
 * GET  /api/ai/bank-suggestions?bankAccountId=<uuid>
 *   → { suggestions: BankSuggestion[], threshold, autoApplyEnabled, trainedOn }
 *   Learned-categorizer suggestion per unreviewed feed line (rules win; source 'rule'|'model').
 *
 * POST /api/ai/bank-suggestions
 *   { action: 'auto-apply', bankAccountId, bankTransactionIds? } → AutoApplyResult — posts lines
 *       at/above the company threshold through the normal categorize service (only the listed
 *       lines when bankTransactionIds is given); its bankTransactionIds are the lines it posted.
 *   { action: 'auto-apply-preview', bankAccountId, bankTransactionIds? } → AutoApplyPreview —
 *       what auto-apply would post now, tried and rolled back; nothing is saved.
 *   { action: 'llm', bankTransactionId }   → LlmCategorySuggestion — ask the AI router for a
 *       second opinion on a low-confidence line (existing accounts only; nothing is posted).
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getServerContext } from '@/lib/context';
import {
  autoApplyBankSuggestions,
  llmSuggestBankCategory,
  previewAutoApplyBankSuggestions,
  suggestBankCategories,
} from '@/lib/services/aiCategorizer';
import { zodErrorBody } from '@/lib/validation/helpers';
import { bankSuggestionActionSchema } from '@/lib/validation/ai';
import { aiErrorResponse } from '../_errors';

export async function GET(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const bankAccountId = req.nextUrl.searchParams.get('bankAccountId');
    if (!bankAccountId || !z.string().uuid().safeParse(bankAccountId).success) {
      return NextResponse.json({ error: 'bankAccountId query parameter is required.' }, { status: 400 });
    }
    return NextResponse.json(await suggestBankCategories(ctx, bankAccountId));
  } catch (err) {
    return aiErrorResponse(err, 'GET /api/ai/bank-suggestions');
  }
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await getServerContext();
    const parsed = bankSuggestionActionSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return NextResponse.json(zodErrorBody(parsed.error), { status: 400 });
    if (parsed.data.action === 'auto-apply') {
      const { bankAccountId, bankTransactionIds } = parsed.data;
      return NextResponse.json(await autoApplyBankSuggestions(ctx, bankAccountId, { bankTransactionIds }));
    }
    if (parsed.data.action === 'auto-apply-preview') {
      const { bankAccountId, bankTransactionIds } = parsed.data;
      return NextResponse.json(await previewAutoApplyBankSuggestions(ctx, bankAccountId, { bankTransactionIds }));
    }
    return NextResponse.json(await llmSuggestBankCategory(ctx, parsed.data.bankTransactionId));
  } catch (err) {
    return aiErrorResponse(err, 'POST /api/ai/bank-suggestions');
  }
}
