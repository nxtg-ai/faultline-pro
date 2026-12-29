import type { FastifyInstance } from 'fastify';
import { requireApiKey } from '../plugins/auth.js';
import { getUsageMeter } from '../store/usage.js';
import { resolveTier } from '../plugins/ratelimit.js';
import { getMonthlyCap, isUsageCapEnabled } from '../store/entitlements.js';
import { nextMonthResetEpoch } from '../plugins/usage-cap.js';
import { getProviderSpendLedger, getProviderSpendStatus } from '../store/provider-spend.js';
import { SPEND_CAP_TIERS } from '../plugins/provider-spend-cap.js';
import { getGroundingAllowanceStatus } from '../store/grounding-allowance.js';
import { getJudgeModelStatus } from '../store/judge-model-count.js';
import { unnamedScans } from '../lib/person.js';
import { getFullScanJobStore } from '../store/full-scan-jobs.js';
import { isMeteredKey } from '../lib/claim-meter.js';
import { BILLED_VERDICTS, getClaimMeter, isClaimMeterEnabled } from '../store/claim-meter.js';
import { getKeyStore } from '../store/keys.js';
import { customerKeysState } from '../lib/key-issuance.js';
import { currentMonth } from '../store/provider-spend.js';

/** Every billed verdict at 0, so the shape is the same before the first claim. */
function verdictCounts(byVerdict: Record<string, number>): Record<string, number> {
  return { ...Object.fromEntries(BILLED_VERDICTS.map((v) => [v, 0])), ...byVerdict };
}

/** Keystore file counters for admin GET /usage. No key material. */
function keystoreBlock() {
  const store = getKeyStore();
  return {
    keys: store.size,
    persisted: store.isPersisted(),
    loadFailures: store.getLoadFailures(),
    writeFailures: store.getWriteFailures(),
    idempotencyWriteFailures: store.getIdempotencyWriteFailures(),
  };
}

/** A metered key's claim position this month. `cap` and `remaining` are null while no claimCap is set. */
function claimsBlock(keyId: string) {
  const meter = getClaimMeter();
  const period = currentMonth();
  const own = getKeyStore().validateById(keyId)?.claimCap;
  const cap = typeof own === 'number' ? own : null;
  const { used, byVerdict } = meter.usageFor(keyId, period);
  const reserved = meter.reservedFor(keyId);
  const remaining = cap === null ? null : Math.max(0, cap - used - reserved);
  return { period, cap, used, reserved, remaining, byVerdict: verdictCounts(byVerdict) };
}

/** Fleet claim totals (admin only). `enabled` says whether the meter switch is on. */
function claimMeterBlock() {
  const totals = getClaimMeter().totals();
  return { enabled: isClaimMeterEnabled(), ...totals, byVerdict: verdictCounts(totals.byVerdict) };
}

export async function usageRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get('/usage', { config: { access: 'owner' }, preHandler: requireApiKey, schema: { tags: ['Analytics'], summary: 'Per-key daily scan usage counts, monthly quota and claim meter' } }, async (request, reply) => {
    const keyId = request.keyId ?? 'unknown';
    const meter = getUsageMeter();

    // Monthly quota surface (item 1): the cap, this month's usage, and remaining.
    // `enforced` reflects whether the cap gate is live (dormant until go-live).
    const tier = resolveTier(keyId);
    const cap = getMonthlyCap(tier);
    const monthUsed = meter.getMonthlyCount(keyId);
    const quota = {
      tier,
      enforced: isUsageCapEnabled(),
      limit: cap, // null = unlimited
      used: monthUsed,
      remaining: cap === null ? null : Math.max(0, cap - monthUsed),
      resetEpoch: nextMonthResetEpoch(),
    };

    // Fleet provider-spend budget (A-110 item 1) — ADMIN ONLY. It is our COGS and
    // runway position, not the caller's quota; leaking it to every API key would
    // publish what Faultline spends. Customers see `quota`; operators see both.
    // `ledgerWriteFailures` > 0 means the ledger file is not being written and the
    // budget only lives in this process (N-230 instrument).
    // The measurement key sees the budget and the grounding allowance too: its
    // runners stop themselves on both. It does not see fleetwide refunds.
    const isAdmin = tier === 'admin';
    const seesBudget = isAdmin || tier === 'measurement';
    const providerBudget = seesBudget
      ? {
        ...getProviderSpendStatus(),
        appliesTo: [...SPEND_CAP_TIERS],
        ledgerWriteFailures: getProviderSpendLedger().getWriteFailures(),
      }
      : undefined;
    // Daily Gemini grounded-prompt count vs Google's free allowance (N-230,
    // Asif ruling 2026-10-01). Admin only for the same reason as providerBudget.
    const groundingAllowance = seesBudget ? getGroundingAllowanceStatus() : undefined;
    // Which Gemini model judged each claim over the last 7 UTC days, and the fallback judge's
    // share (GoPMO 1.18.11.7.127, item 4: above 10% is the signal to price a higher tier). The admin
    // key only: fleet-wide figures, not for the measurement key.
    const judgeModels = isAdmin ? getJudgeModelStatus() : undefined;
    // Full-scan refund rate over the trailing 7 days, from the terminal-job ledger
    // (emma-soul condition 4, GoPMO 1.18.11.3.12). `alert` = refunded units above
    // 10% of charged units; fp then reports the cause. Admin only: fleet-wide.
    const fullScanRefunds = isAdmin ? getFullScanJobStore().refundSummary() : undefined;
    // Claim meter: a metered key sees its own month; admin sees fleet totals and
    // the usage record's position (what the billing side syncs from).
    const claims = isMeteredKey(request.keyId) ? claimsBlock(request.keyId) : undefined;
    const claimMeter = isAdmin ? claimMeterBlock() : undefined;
    const usageRecords = isAdmin ? getClaimMeter().status() : undefined;
    // Keystore file health, admin only. `loadFailures` > 0: the keystore file
    // existed at startup but could not be read, so its keys do not authenticate.
    // `writeFailures` > 0: changes are held in memory only and a restart loses them.
    const keystore = isAdmin ? keystoreBlock() : undefined;
    // Whether a customer (non-admin) key would be issued now, from the same check
    // POST /keys runs. Admin only. faultline-web reads it before taking payment
    // for a key (GoPMO 1.18.11.7.10); an absent field means closed to that reader.
    const customerKeys = isAdmin ? customerKeysState() : undefined;

    return reply.status(200).send({
      keyId,
      usage: meter.getUsage(keyId),
      quota,
      ...(providerBudget ? { providerBudget } : {}),
      ...(groundingAllowance ? { groundingAllowance } : {}),
      ...(judgeModels ? { judgeModels } : {}),
      ...(fullScanRefunds ? { fullScanRefunds } : {}),
      // How often the website named nobody for a scan: 0 when every name arrives (lib/person.ts).
      ...(isAdmin ? { unnamedScans: unnamedScans() } : {}),
      ...(claims ? { claims } : {}),
      ...(claimMeter ? { claimMeter } : {}),
      ...(usageRecords ? { usageRecords } : {}),
      ...(keystore ? { keystore } : {}),
      ...(customerKeys ? { customerKeys } : {}),
    });
  });
}
