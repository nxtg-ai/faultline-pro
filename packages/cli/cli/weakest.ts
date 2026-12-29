/**
 * Weakest-Link Analysis formatter — pure ASCII output, no I/O, no side effects.
 *
 * Formats a WeakestLinkAnalysis into a human-readable ASCII report suitable
 * for terminal display: the order, the verdict, no figure (GoPMO 1.18.11.45).
 */

// ---------------------------------------------------------------------------
// Types (mirrored from analysis/weakest-link.ts to avoid compile-time coupling)
// ---------------------------------------------------------------------------

export interface ClaimFragility {
  claimId: string;
  claimText: string;
  claimType: 'fact' | 'opinion' | 'interpretation';
  importance: number;
  status: string;
  confidenceScore: number;
  fragilityScore: number;
  fragilityReason: string;
}

export interface WeakestLinkAnalysis {
  weakestClaim: ClaimFragility | null;
  rankedClaims: ClaimFragility[];
  argumentStrength: 'resilient' | 'stable' | 'fragile' | 'critical';
  strengthScore: number;
  summary: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STATUS_ICONS: Record<string, string> = {
  contradicted: '[X]',
  mixed: '[?]',
  unverified: '[?]',
  supported: '[v]',
};

const DEFAULT_TOP_N = 5;

/** The verdict in one line. It says what the check found and gives no figure. */
const WHY: Record<string, string> = {
  contradicted: 'Contradicted by its sources',
  mixed: 'Its sources disagree',
  unverified: 'No source settles it',
  supported: 'Supported by its sources',
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Return the status icon for a given claim status string.
 */
function statusIcon(status: string): string {
  const normalised = status.toLowerCase();
  return STATUS_ICONS[normalised] ?? '[?]';
}

/**
 * Format a single ranked claim entry.
 *
 * @param claim - The claim fragility data
 * @param rank - 1-based rank number
 * @param isWeakest - Whether to append the "<< WEAKEST LINK" label
 */
function formatClaimEntry(claim: ClaimFragility, rank: number, isWeakest: boolean): string {
  const icon = statusIcon(claim.status);
  const label = isWeakest ? '  << WEAKEST LINK' : '';

  const lines: string[] = [];
  lines.push(`  ${rank}. ${icon} Importance: ${claim.importance}/5${label}`);
  lines.push(`     "${claim.claimText}"`);
  lines.push(`     ${WHY[claim.status.toLowerCase()] ?? 'Not checked'}`);

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Format a WeakestLinkAnalysis into a human-readable ASCII report.
 *
 * @param analysis - The weakest-link analysis result
 * @param topN - Maximum number of fragile claims to display (default 5)
 * @returns Formatted ASCII string suitable for terminal output
 */
export function formatWeakestLinkAnalysis(analysis: WeakestLinkAnalysis, topN: number = DEFAULT_TOP_N): string {
  if (!analysis.weakestClaim) {
    return 'No verified claims to analyze for weakest-link detection.';
  }

  const lines: string[] = [];
  lines.push('Weakest-Link Analysis');
  lines.push('\u2550'.repeat(21));
  lines.push('Ordered by importance, verdict and legal category taken together, the weakest first.');
  lines.push('');

  const claimsToShow = analysis.rankedClaims.slice(0, topN);
  const count = claimsToShow.length;
  lines.push(count === 1 ? 'The weakest claim:' : `The ${count} weakest claims:`, '');

  for (let i = 0; i < claimsToShow.length; i++) {
    lines.push(formatClaimEntry(claimsToShow[i], i + 1, i === 0));
    if (i < claimsToShow.length - 1) {
      lines.push('');
    }
  }

  return lines.join('\n');
}
