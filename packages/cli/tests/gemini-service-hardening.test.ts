/**
 * Gemini Service + Rules Registry Hardening Tests (N-152) — GS1–GS8
 *
 * Covers uncovered branches in two modules:
 *   GS1–GS5 : services/geminiService.ts
 *              cleanJson() markdown code-block path (line 18)
 *              cleanJson() no-JSON fallback path (line 42)
 *              verifyClaim() JSON parse failure → response.text fallback (lines 155-159)
 *              verifyClaim() grounding chunks → sources array (line 167)
 *              extractClaims() early-return guards (line 53)
 *   GS6–GS8 : rules/registry.ts
 *              loadCustomYamlRules() loop body — loads and registers factories (lines 46-52)
 *              _resetYamlState() loop body — deletes loaded yamlFactories (lines 145-147)
 *              loadBuiltInYamlRules() idempotency guard (lines 26-27)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock @google/genai before importing geminiService ─────────────────────────

const mockGenerateContent = vi.fn();

vi.mock('@google/genai', () => ({
  GoogleGenAI: class MockGoogleGenAI {
    models = { generateContent: mockGenerateContent };
  },
}));

import { ONE_SOURCE, requestKind, searchThenJudge } from './gemini-search-judge.js';
import { extractClaims, verifyClaim } from '../services/geminiService.js';
import type { Claim } from '../types.js';
import {
  loadCustomYamlRules,
  loadBuiltInYamlRules,
  listRules,
  _resetYamlState,
  registerRule,
  unregisterRule,
} from '../rules/registry.js';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const YAML_DIR = resolve(__dir, '../rules/yaml');

const CLAIM: Claim = { id: 'c1', text: 'The Earth is flat.', type: 'fact', importance: 5 };

// ===========================================================================
// GS1–GS5 — services/geminiService.ts uncovered branches
// ===========================================================================

describe('geminiService.ts — cleanJson branches + verifyClaim fallbacks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GS1: cleanJson extracts JSON from ```json code block (line 18)', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '```json\n{"status":"contradicted","explanation":"The Earth is spherical."}\n```',
      candidates: [{ groundingMetadata: { groundingChunks: [{ web: { title: 'Refuting source', uri: 'https://refute.example/a' } }] } }],
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.status).toBe('contradicted');
    expect(result.explanation).toContain('spherical');
  });

  it('a claim that quotes a code block is read whole, not only what the block holds', async () => {
    const claims = [{ id: 'c1', text: 'The page says ```json\n[1]\n``` is valid.', type: 'fact', importance: 3 }];
    mockGenerateContent.mockResolvedValue({ text: JSON.stringify(claims) });
    expect(await extractClaims('The page says so.', 'test-key')).toMatchObject(claims);
  });

  it('GS2: cleanJson fallback path when response has no JSON delimiters (line 42)', async () => {
    // Text with no { or [ → cleanJson strips ```json markers and trims → JSON.parse fails
    // → the claim is reported as not checked
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: 'plain prose with no JSON structure here',
      candidates: ONE_SOURCE,
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    // JSON parse fails → unchecked, not a verdict (al:5b18840b0116047a item c)
    expect(result.status).toBe('unverified');
    expect(result.apiErrorReason).toBe('provider_unparseable');
    expect(result.explanation).not.toContain('plain prose');
  });

  it('GS3: broken JSON from the judge is unchecked, not a verdict', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{status: contradicted, missing: quotes}',
      candidates: ONE_SOURCE,
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.status).toBe('unverified');
    expect(result.apiError).toBe(true);
    expect(result.apiErrorReason).toBe('provider_unparseable');
  });

  it('GS4: grounding chunks → sources array populated (line 167)', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"supported","explanation":"Confirmed by sources."}',
      candidates: [{
        groundingMetadata: {
          groundingChunks: [
            { web: { title: 'NASA', uri: 'https://nasa.gov/earth' } },
            { web: { title: 'NOAA', uri: 'https://noaa.gov/ocean' } },
          ],
        },
      }],
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.status).toBe('supported');
    expect(result.sources).toHaveLength(2);
    expect(result.sources![0]!.title).toBe('NASA');
    expect(result.sources![1]!.title).toBe('NOAA');
  });

  // Google's grounding terms require Search Suggestions to be shown unaltered
  // with a grounded result (fw al:da4e96a09515f831, GoPMO 1.18.11.3).
  const CHIP = '<style>.container{display:flex}</style><div class="container"><a class="chip" href="https://www.google.com/search?q=earth+shape">earth shape</a></div>';

  it('GS4b: Search Suggestions pass through byte-for-byte with the verdict', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"contradicted","explanation":"The Earth is an oblate spheroid."}',
      candidates: [{
        groundingMetadata: {
          groundingChunks: [{ web: { title: 'NASA', uri: 'https://nasa.gov/earth' } }],
          searchEntryPoint: { renderedContent: CHIP, sdkBlob: 'ignored' },
          webSearchQueries: ['earth shape', 'is the earth flat'],
        },
      }],
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.status).toBe('contradicted');
    expect(result.searchEntryPoint).toEqual({ renderedContent: CHIP });
    expect(result.searchEntryPoint!.renderedContent).toBe(CHIP);
    expect(result.webSearchQueries).toEqual(['earth shape', 'is the earth flat']);
  });

  // No grounded explanation or source is shown for an unreadable reply, so there is
  // nothing the Search Suggestions would have to accompany.
  it('GS4c: an unreadable reply carries no sources and no Search Suggestions', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: 'plain prose verdict',
      candidates: [{ groundingMetadata: { ...ONE_SOURCE[0].groundingMetadata, searchEntryPoint: { renderedContent: CHIP }, webSearchQueries: ['q'] } }],
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.parseFallback).toBe(true);
    expect(result.sources).toEqual([]);
    expect(result.apiErrorReason).toBe('provider_unparseable');
    expect('searchEntryPoint' in result).toBe(false);
    expect('webSearchQueries' in result).toBe(false);
  });

  it('GS4d: no suggestions in the response means no fields on the verdict', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"supported","explanation":"ok"}',
      // One web source, so the supported verdict stands and only the empty suggestion fields are under test.
      candidates: [{ groundingMetadata: { groundingChunks: [{ web: { title: 'S', uri: 'https://s.example/a' } }], webSearchQueries: [], searchEntryPoint: { renderedContent: '' } } }],
    }));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.status).toBe('supported');
    expect('searchEntryPoint' in result).toBe(false);
    expect('webSearchQueries' in result).toBe(false);
  });

  it('GS4e: an API error carries no suggestions', async () => {
    mockGenerateContent.mockRejectedValue(new Error('503 model overloaded'));

    const result = await verifyClaim(CLAIM, 'test-key');

    expect(result.apiError).toBe(true);
    expect('searchEntryPoint' in result).toBe(false);
    // A check that never ran names no provider or time (GoPMO 1.18.11.3 P1a).
    expect(result.provenance).toBeUndefined();
  });

  it('GS5: extractClaims returns [] when both text and image are falsy (line 53)', async () => {
    const result = await extractClaims('', 'test-key');
    expect(result).toEqual([]);
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });
});

// ===========================================================================
// GS6–GS8 — rules/registry.ts uncovered branches
// ===========================================================================

describe('rules/registry.ts — YAML loader branches', () => {
  beforeEach(() => {
    _resetYamlState();
  });

  it('GS6: loadCustomYamlRules() loop body — registers factories from YAML dir (lines 46-52)', () => {
    // Use the built-in yaml/ dir which has bias.yaml, pii.yaml, security.yaml
    const count = loadCustomYamlRules(YAML_DIR);

    // At least 1 rule loaded — covers the for-loop body (lines 49-51)
    expect(count).toBeGreaterThanOrEqual(1);

    // Registered rules appear in listRules()
    const names = listRules();
    expect(names.length).toBeGreaterThan(0);

    // Cleanup
    for (const name of names) {
      unregisterRule(name);
    }
  });

  it('GS7: _resetYamlState() loop body deletes yamlFactories entries (lines 145-147)', () => {
    // Load YAML rules so yamlFactories is populated
    loadBuiltInYamlRules();

    // _resetYamlState() must iterate the yamlFactories map and delete each key
    // The loop body (lines 145-147) is only hit when there are entries to delete
    _resetYamlState();

    // After reset, loading again should re-populate (yamlLoaded === false)
    loadBuiltInYamlRules();
    const names = listRules();
    expect(names.length).toBeGreaterThan(0);
  });

  it('GS8: loadBuiltInYamlRules() idempotent — second call is a no-op (lines 26-27)', () => {
    loadBuiltInYamlRules(); // first call — sets yamlLoaded = true
    const countAfterFirst = listRules().length;

    loadBuiltInYamlRules(); // second call — early-return branch (line 26)
    const countAfterSecond = listRules().length;

    // Count must be identical — no duplicate registrations
    expect(countAfterSecond).toBe(countAfterFirst);
  });
});

// ===========================================================================
// CAL-1–CAL-5 — N-215 calibration prompt hardening
// Validates that verifyClaim sends a prompt with the multi-point calibration
// rule that prevents Gemini Flash from over-committing to "contradicted" on
// genuinely ambiguous claims (B3 failure pattern: coffee/hot beverages +
// cancer — IARC Group 2A, conflicting meta-analyses, dose-dependent effects).
// ===========================================================================

/** The one judge prompt a verify sent. The search prompt carries no rule. */
function judgePrompt(): string {
  const requests = mockGenerateContent.mock.calls.map((c) => c[0] as { contents: string });
  expect(requests.map(requestKind)).toEqual(['search', 'judge']);
  return requests[1]!.contents;
}

describe('verifyClaim — N-215 calibration prompt hardening (CAL-1–CAL-5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('CAL-1: prompt contains multi-point CALIBRATION RULE header', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"mixed","explanation":"Conflicting meta-analyses."}',
      candidates: ONE_SOURCE,
    }));

    await verifyClaim(
      { id: 'c1', text: 'Coffee consumption increases cancer risk.', type: 'fact', importance: 4 },
      'test-key'
    );

    const prompt = judgePrompt();
    expect(prompt).toContain('CALIBRATION RULE');
    expect(prompt).toContain('"mixed"');
    expect(prompt).toContain('"contradicted"');
  });

  it('CAL-2: prompt includes IARC and dose-dependent calibration triggers', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"mixed","explanation":"IARC Group 2A classification applies."}',
      candidates: ONE_SOURCE,
    }));

    await verifyClaim(
      { id: 'c2', text: 'Hot beverages at temperatures above 65°C are carcinogenic.', type: 'fact', importance: 4 },
      'test-key'
    );

    const prompt = judgePrompt();
    expect(prompt).toContain('IARC');
    expect(prompt).toContain('dose-dependent');
  });

  it('CAL-3: prompt contains "when in doubt" tie-breaking rule favouring mixed', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"mixed","explanation":"Evidence is contested."}',
      candidates: ONE_SOURCE,
    }));

    await verifyClaim(
      { id: 'c3', text: 'Red wine prevents cardiovascular disease.', type: 'fact', importance: 3 },
      'test-key'
    );

    const prompt = judgePrompt();
    // The tie-breaking rule must be present — ensures "mixed" is preferred over "contradicted" when uncertain
    expect(prompt).toContain('When in doubt');
    expect(prompt).toContain('always choose "mixed"');
  });

  it('CAL-4: mock returns "mixed" for conflicting evidence → status "mixed" preserved', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"mixed","explanation":"Some studies support, others refute — contested scientific consensus."}',
      // One web source: a sourceless mixed verdict is reported as unverified.
      candidates: [{ groundingMetadata: { groundingChunks: [{ web: { title: 'S', uri: 'https://s.example/a' } }] } }],
    }));

    const result = await verifyClaim(
      { id: 'c4', text: 'Coffee causes cancer in humans.', type: 'fact', importance: 4 },
      'test-key'
    );

    expect(result.status).toBe('mixed');
    expect(result.explanation).toContain('contested');
  });

  it('CAL-5: mock returns "contradicted" for unambiguous denial → status "contradicted" preserved', async () => {
    mockGenerateContent.mockImplementation(searchThenJudge({
      text: '{"status":"contradicted","explanation":"Overwhelming, uncontested evidence shows the Earth is spherical."}',
      candidates: [{ groundingMetadata: { groundingChunks: [{ web: { title: 'Refuting source', uri: 'https://refute.example/a' } }] } }],
    }));

    const result = await verifyClaim(
      { id: 'c5', text: 'The Earth is flat.', type: 'fact', importance: 5 },
      'test-key'
    );

    // Calibration rule does not suppress clear-cut denials
    expect(result.status).toBe('contradicted');
    expect(result.explanation).toContain('spherical');
  });
});
