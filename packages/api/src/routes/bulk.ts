import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import AdmZip from 'adm-zip';
import { requireApiKey } from '../plugins/auth.js';
import { enforceMonthlyCap } from '../plugins/usage-cap.js';
import {
  enforceProviderSpendCap,
  PROVIDER_BUDGET_EXHAUSTED,
  providerBudgetRefuses,
  resolveSpendCapTier,
} from '../plugins/provider-spend-cap.js';
import { ExtractionError } from '@nxtg/faultline/providers/extraction-error.js';
import { BusyError, isRefusedText, sendExtractionFailed } from '../lib/extraction-failure.js';
import { places } from '../store/places.js';
import { scanPersonOf } from '../lib/person.js';
import { bodyOver, takeBody } from '../lib/request-body.js';
import { ownsOrAdmin } from '../lib/ownership.js';
import { getBulkJobStore, type BulkFileResult } from '../store/bulk-jobs.js';
import { scanInRequestMode } from '../lib/grounding.js';
import { scanWithSpend } from '../lib/scan-spend.js';
import type { Provider } from '../store/jobs.js';
import { ENGINE_VERIFY_CAP, meteredScan } from '../lib/claim-meter.js';
import { engineVerifyCap, requireClaimHeadroom } from '../plugins/claim-meter.js';
import type { ManagedScanCostEvent } from '../store/costs.js';

/** The most one file of an archive may hold, unpacked. */
const MAX_FILE_BYTES = 2_000_000;

const ALLOWED_EXTENSIONS = new Set(['.txt', '.md', '.json']);

function getExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx !== -1 ? filename.slice(idx).toLowerCase() : '';
}

async function scanFile(entry: AdmZip.IZipEntry, provider: Provider, keyId: string): Promise<BulkFileResult> {
  const filename = entry.entryName;
  try {
    // The size the archive states is the most that is unpacked.
    if (entry.header.size > MAX_FILE_BYTES) throw new ExtractionError('text_too_demanding');
    const text = entry.getData().toString('utf8');
    // Each file is metered on its own; once the key's cap is reached the rest fail unscanned.
    const result = await meteredScan(keyId, ENGINE_VERIFY_CAP, randomUUID(), provider, () => scanWithSpend({ text, provider, keyId, placed: true }, () => scanInRequestMode(text, provider)));
    return {
      filename,
      status: 'done',
      overallRisk: result.overallRisk as string,
      claimCount: Array.isArray(result.claims) ? result.claims.length : 0,
    };
  } catch (err) {
    return { filename, status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

async function processBulkJob(
  jobId: string,
  zipBuffer: Buffer,
  provider: Provider,
  keyId: string,
  spendCapTier: ManagedScanCostEvent['tier'],
): Promise<void> {
  const store = getBulkJobStore();
  store.update(jobId, { status: 'running' });

  let zip: AdmZip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.fail(jobId, message);
    return;
  }

  const entries = zip
    .getEntries()
    .filter((e) => !e.isDirectory && ALLOWED_EXTENSIONS.has(getExtension(e.entryName)));

  for (const [index, entry] of entries.entries()) {
    const place = await places.background.turn();
    try {
      // The route gate ran once, at upload. Each file is a provider call, so the
      // budget is checked again before each one: once it refuses, this file and
      // every remaining one fail unscanned.
      if (providerBudgetRefuses(spendCapTier)) {
        for (const skipped of entries.slice(index)) {
          store.recordFileResult(jobId, { filename: skipped.entryName, status: 'failed', error: PROVIDER_BUDGET_EXHAUSTED });
        }
        break;
      }
      store.recordFileResult(jobId, await scanFile(entry, provider, keyId));
    } finally {
      place.free();
    }
  }

  store.complete(jobId);
}

export async function bulkRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /scan/bulk — accepts ZIP archive, returns jobId immediately (202)
  fastify.post<{ Querystring: { provider?: string } }>(
    '/scan/bulk',
    { config: { access: 'owner' }, preHandler: [requireApiKey, enforceMonthlyCap, enforceProviderSpendCap, requireClaimHeadroom(engineVerifyCap())], schema: { tags: ['Jobs'], summary: 'Upload ZIP of documents for async bulk scan' } },
    async (request, reply) => {
      // Its place is taken at the start and given back when the last file is read.
      const archive = places.archives.take(1, scanPersonOf(request));
      if (archive === undefined) return sendExtractionFailed(reply, new BusyError());
      let working = false;
      try {
        let zipBuffer: Buffer | null = null;

        try {
          const parts = request.parts();
          for await (const part of parts) {
            if (part.type === 'file' && part.fieldname === 'archive') {
              const chunks: Buffer[] = [];
              for await (const chunk of part.file) {
                takeBody(request, (chunk as Buffer).length);
                chunks.push(chunk as Buffer);
              }
              zipBuffer = Buffer.concat(chunks);
            } else if (part.type === 'file') {
              // drain unrecognised file fields
              await part.toBuffer();
            }
          }
        } catch (err) {
          if (isRefusedText(err)) return sendExtractionFailed(reply, err);
          const message = err instanceof Error ? err.message : String(err);
          return reply.status(500).send({ error: message });
        }

        if (zipBuffer === null || zipBuffer.length === 0) {
          return reply.status(400).send({ error: 'No archive field in multipart request.' });
        }

        // Determine total entry count for job creation
        let entryCount = 0;
        try {
          const zip = new AdmZip(zipBuffer);
          entryCount = zip
            .getEntries()
            .filter((e) => !e.isDirectory && ALLOWED_EXTENSIONS.has(getExtension(e.entryName)))
            .length;
        } catch {
          return reply.status(400).send({ error: 'Invalid or unreadable ZIP archive.' });
        }

        bodyOver(request);

        // Gemini by default, as on every hosted scan route: the privacy page names it.
        const provider = ((request.query as { provider?: string }).provider ?? 'gemini') as Provider;
        const job = getBulkJobStore().create(entryCount, request.keyId);

        if (entryCount === 0) {
          // Nothing to process — mark done immediately
          getBulkJobStore().complete(job.id);
          return reply.status(202).send({ jobId: job.id });
        }

        // Fire-and-forget background processing
        const spendCapTier = resolveSpendCapTier(request.keyId, request.headers['x-user-tier']);
        working = true;
        void processBulkJob(job.id, zipBuffer, provider, request.keyId ?? 'unknown', spendCapTier).finally(() => archive.free());

        return reply.status(202).send({ jobId: job.id });
      } finally {
        if (!working) archive.free();
      }
    },
  );

  // GET /jobs/:id/progress — returns BulkJob or 404
  fastify.get<{ Params: { id: string } }>(
    '/jobs/:id/progress',
    {
      config: { access: 'owner' },
      // Filenames, per-file risk and errors are the creator's data: a key is
      // required and only the creating key (or an admin key) may read them.
      // It had no key check at all (seat A on 43264e7, pre-existing HIGH).
      preHandler: requireApiKey,
      schema: {
        tags: ['Jobs'],
        summary: 'Get progress and results of a bulk scan job',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
    },
    async (request, reply) => {
      const store = getBulkJobStore();
      const job = store.get(request.params.id);
      if (!job || !ownsOrAdmin(request, store.ownerOf(job.id))) {
        return reply.status(404).send({ error: 'Job not found.' });
      }
      return reply.status(200).send(job);
    },
  );
}
