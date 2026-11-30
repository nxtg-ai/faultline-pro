// Validates: claim meter and usage-record contract (billing-event rule 5, a key's payer is set once)
//
// lib/payer-binding.ts decides whether a key has accepted work from probes the
// stores register when their modules load, so the key routes never import the
// scan engine. This file imports only the server and the probe registry: if
// the real server stopped loading one of those stores, or a store stopped
// registering, a key with work waiting there could be given a payer.
import { describe, it, expect } from 'vitest';
import { buildServer } from '../src/server.js';
import { acceptedWorkProbeNames } from '../src/lib/payer-binding.js';

describe('accepted-work probes', () => {
  it('the real server registers a probe for every store that holds work to run later', async () => {
    const app = buildServer();
    await app.ready();
    try {
      expect(acceptedWorkProbeNames()).toEqual(['bulk-jobs', 'full-scan-jobs', 'jobs', 'scan-queue', 'schedules']);
    } finally {
      await app.close();
    }
  });
});
