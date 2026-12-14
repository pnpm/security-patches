import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  collectCoveredGhsas,
  extractNpmCandidates,
  getCachedDownloads,
  loadDownloadsCache,
  parseArgs,
  resolveWeeklyDownloads,
  saveDownloadsCache,
} from '../scripts/find-advisories.mjs'

test('collectCoveredGhsas normalizes case from config.yaml rules', () => {
  const covered = collectCoveredGhsas({
    patchedDependencies: {
      unused: 'ignore',
      rules: {
        'foo@1.0.0': {
          path: './foo/1.0.0.patch',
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
    { sinceIso: '2026-12-01T00:00:00Z' }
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
    { minWeeklyDownloads: 50_000, limit: 10, pages: 3, days: 7 }
  )
})

test('resolveWeeklyDownloads caches successful bulk and scoped lookups without caching errors', async () => {
  const seenUrls = []
  const fakeFetch = async (url) => {
    seenUrls.push(url)
    if (url.endsWith('/stalePkg,foo,bar')) {
      return {
        ok: true,
        json: async () => ({
          foo: { downloads: 500_000 },
          bar: { downloads: 200_000 },
        }),
      }
    }
    if (url.endsWith('/%40scope%2Fok')) {
      return {
        ok: true,
        json: async () => ({ downloads: 150_000 }),
      }
    }
    return { ok: false, status: 429, json: async () => ({}) }
  }

  const now = 1_000_000
  const cache = {
    cachedPkg: { downloads: 300_000, fetchedAt: now - 1000 },
    stalePkg: { downloads: 10_000, fetchedAt: now - 100_000_000 },
  }
  const resolved = await resolveWeeklyDownloads(
    ['cachedPkg', 'stalePkg', 'foo', 'bar', '@scope/ok', '@scope/fail'],
    { cache, now, fetchImpl: fakeFetch }
  )

  assert.equal(resolved.get('cachedPkg'), 300_000)
  assert.equal(resolved.get('foo'), 500_000)
  assert.equal(resolved.get('bar'), 200_000)
  assert.equal(resolved.get('@scope/ok'), 150_000)
  assert.equal(resolved.has('@scope/fail'), false)
  assert.equal(getCachedDownloads(cache, '@scope/fail', now), null)
  assert.equal(seenUrls.some((url) => url.includes('cachedPkg')), false)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-dl-cache-'))
  const cachePath = path.join(tmpDir, 'downloads-cache.json')
  saveDownloadsCache(cache, cachePath)
  assert.deepEqual(loadDownloadsCache(cachePath), cache)
  fs.rmSync(tmpDir, { recursive: true, force: true })
})
