import assert from 'node:assert/strict';
import test from 'node:test';
import {
  collectCoveredGhsas,
  extractNpmCandidates,
  parseArgs,
} from '../scripts/find-advisories.mjs';

test('collectCoveredGhsas normalizes case from config.yaml rules', () => {
  const covered = collectCoveredGhsas({
    patchedDependencies: {
      unused: 'ignore',
      rules: {
        'foo@1.0.0': {
          path: './patches/foo@1.0.0.patch',
          fixes: ['ghsa-1111-2222-3333'],
        },
      },
    },
  });
  assert.equal(covered.has('GHSA-1111-2222-3333'), true);
});

test('extractNpmCandidates filters covered GHSAs, non-npm ecosystems, and old advisories', () => {
  const covered = new Set(['GHSA-1111-2222-3333']);
  const candidates = extractNpmCandidates(
    [
      {
        ghsa_id: 'GHSA-1111-2222-3333',
        published_at: '2026-12-10T00:00:00Z',
        vulnerabilities: [{ package: { ecosystem: 'npm', name: 'already-covered' } }],
      },
      {
        ghsa_id: 'GHSA-aaaa-bbbb-cccc',
        published_at: '2026-11-01T00:00:00Z',
        vulnerabilities: [{ package: { ecosystem: 'npm', name: 'too-old' } }],
      },
      {
        ghsa_id: 'GHSA-dddd-eeee-ffff',
        severity: 'high',
        published_at: '2026-12-10T00:00:00Z',
        summary: 'Prototype pollution',
        html_url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff',
        vulnerabilities: [
          { package: { ecosystem: 'pip', name: 'ignored-pip' } },
          {
            package: { ecosystem: 'npm', name: 'target-pkg' },
            vulnerable_version_range: '< 2.0.0',
            first_patched_version: '2.0.0',
          },
        ],
      },
    ],
    covered,
    { sinceIso: '2026-12-01T00:00:00Z' },
  );

  assert.deepEqual(candidates, [
    {
      ghsaId: 'GHSA-dddd-eeee-ffff',
      severity: 'high',
      publishedAt: '2026-12-10T00:00:00Z',
      packageName: 'target-pkg',
      vulnerableVersionRange: '< 2.0.0',
      firstPatchedVersion: '2.0.0',
      summary: 'Prototype pollution',
      url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff',
    },
  ]);
});

test('parseArgs parses numeric CLI flags', () => {
  assert.deepEqual(
    parseArgs(['--min-weekly-downloads', '50000', '--limit', '10', '--pages', '3', '--days', '7']),
    { minWeeklyDownloads: 50_000, limit: 10, pages: 3, days: 7 },
  );
});
