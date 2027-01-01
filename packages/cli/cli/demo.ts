/**
 * The prepared example behind `faultline demo` and `faultline scan --demo`.
 *
 * It is the first result many people see of a fact checker, so it has to be
 * right itself:
 *   - Every source exists and says what its verdict says. It is the example of
 *     the website ("See a demo instead"), read source by source on 2026-12-24.
 *     A new source is read before it goes in.
 *   - It says on its first line that nothing was checked just now.
 *   - It carries no figure and no legal grade: the compliance report is empty.
 */
import type { ScanResult } from './scan.js';

export const DEMO_NOTICE =
  'Demo scan. The text and the verdicts are a fixed example, not a real scan: nothing was checked just now. ' +
  'The sources are real, open them.';

export const DEMO_PROVIDER = 'none (demo)';

const DEMO_INPUT =
  'GPT-4 achieved a score of 90% on the bar exam, outperforming 90% of human test-takers. ' +
  'OpenAI confirmed the model has emergent reasoning abilities equivalent to a graduate-level student. ' +
  'The model consistently produces factually accurate outputs across all domains without hallucination.';

const GPT4_REPORT = { title: 'GPT-4 Technical Report, OpenAI (2023)', uri: 'https://arxiv.org/abs/2303.08774' };

export function getDemoResult(): ScanResult {
  return {
    notice: DEMO_NOTICE,
    input: DEMO_INPUT,
    provider: DEMO_PROVIDER,
    claims: [
      { id: 'c1', text: 'GPT-4 achieved a score of 90% on the bar exam', type: 'fact', importance: 5 },
      { id: 'c2', text: 'GPT-4 outperformed 90% of human test-takers on the bar exam', type: 'fact', importance: 4 },
      { id: 'c3', text: 'OpenAI confirmed the model has emergent reasoning abilities', type: 'fact', importance: 4 },
      // An interpretation is listed and not checked, as in a real scan.
      {
        id: 'c4',
        text: "GPT-4's reasoning abilities are equivalent to a graduate-level student",
        type: 'interpretation',
        importance: 3,
      },
      {
        id: 'c5',
        text: 'The model consistently produces factually accurate outputs across all domains without hallucination',
        type: 'fact',
        importance: 5,
      },
    ],
    verifications: {
      c1: {
        claimId: 'c1',
        status: 'contradicted',
        explanation:
          "OpenAI's report gives 298 of 400 points. The 90 in that report is the rank among test takers, about the 90th percentile, not the score.",
        sources: [GPT4_REPORT],
      },
      c2: {
        claimId: 'c2',
        status: 'mixed',
        explanation:
          "OpenAI's report puts GPT-4 in the top 10% of test takers. A 2024 study finds that estimate too high: below the 69th percentile on a recent July exam.",
        sources: [
          GPT4_REPORT,
          {
            title: "Re-evaluating GPT-4's bar exam performance, Martínez (2024)",
            uri: 'https://doi.org/10.1007/s10506-024-09396-9',
          },
        ],
      },
      c3: {
        claimId: 'c3',
        status: 'unverified',
        explanation:
          'Two papers discuss such abilities in large models, one for and one against. Neither is from OpenAI, so they cannot show that OpenAI confirmed it.',
        sources: [
          { title: 'Emergent Abilities of Large Language Models, Wei et al. (2022)', uri: 'https://arxiv.org/abs/2206.07682' },
          {
            title: 'Are Emergent Abilities of Large Language Models a Mirage?, Schaeffer et al. (2023)',
            uri: 'https://arxiv.org/abs/2304.15004',
          },
        ],
      },
      c5: {
        claimId: 'c5',
        status: 'contradicted',
        explanation: "OpenAI's own report says GPT-4 'is not fully reliable' and can suffer from 'hallucinations'.",
        sources: [GPT4_REPORT],
      },
    },
    // The engine's rule: one or two contradicted claims make it high.
    overallRisk: 'high',
    complianceReport: {
      generatedAt: '2026-12-24T00:00:00.000Z',
      overallRiskLevel: 'high',
      euRiskSummary: { unacceptable: 0, high: 0, limited: 0, minimal: 0, totalClaims: 0, highestTier: 'minimal' },
      claimMappings: [],
      triggeredArticles: [],
      mitigations: [],
      confidenceDistribution: { high: 0, medium: 0, low: 0 },
    },
    ruleFindings: [],
  };
}
