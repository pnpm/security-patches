import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import YAML from 'yaml'

export function collectCoveredGhsas (config) {
  const covered = new Set()
  const rules = config?.patchedDependencies?.rules
  if (!rules || typeof rules !== 'object') {
    return covered
  }
  for (const rule of Object.values(rules)) {
    for (const id of rule?.fixes ?? []) {
      if (typeof id === 'string') {
        covered.add(id.toUpperCase())
      }
    }
  }
  return covered
}

function isEligibleAdvisory (adv, coveredGhsas, sinceIso) {
  const ghsaId = adv?.ghsa_id
  if (!ghsaId || coveredGhsas.has(ghsaId.toUpperCase())) {
    return false
  }
  return !(sinceIso && adv.published_at && adv.published_at < sinceIso)
}

function toCandidate (adv, vuln) {
  const pkg = vuln?.package
  if (pkg?.ecosystem !== 'npm' || !pkg?.name) {
    return null
  }
  return {
    ghsaId: adv.ghsa_id,
    severity: adv.severity ?? 'unknown',
    publishedAt: adv.published_at ?? null,
    packageName: pkg.name,
    vulnerableVersionRange: vuln.vulnerable_version_range ?? null,
    firstPatchedVersion: vuln.first_patched_version ?? null,
    summary: adv.summary ?? '',
    url: adv.html_url ?? `https://github.com/advisories/${adv.ghsa_id}`,
  }
}

export function extractNpmCandidates (advisories, coveredGhsas, { sinceIso } = {}) {
  const candidates = []
  for (const adv of advisories) {
    if (!isEligibleAdvisory(adv, coveredGhsas, sinceIso)) {
      continue
    }
    for (const vuln of adv.vulnerabilities ?? []) {
      const candidate = toCandidate(adv, vuln)
      if (candidate) {
        candidates.push(candidate)
      }
    }
  }
  return candidates
}

export function parseArgs (argv) {
  const opts = {
    minWeeklyDownloads: 100_000,
    limit: 25,
    pages: 2,
    days: 30,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === '--min-weekly-downloads' && next) {
      opts.minWeeklyDownloads = Number(next)
      index += 1
    } else if (arg === '--limit' && next) {
      opts.limit = Number(next)
      index += 1
    } else if (arg === '--pages' && next) {
      opts.pages = Number(next)
      index += 1
    } else if (arg === '--days' && next) {
      opts.days = Number(next)
      index += 1
    }
  }
  return opts
}

async function fetchJson (url, headers = {}) {
  const res = await fetch(url, { headers })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`)
  }
  return res.json()
}

async function fetchAdvisories (pages) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': '@pnpm/security-patches',
  }
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  }
  const pageNumbers = Array.from({ length: pages }, (_, idx) => idx + 1)
  const batches = await Promise.all(
    pageNumbers.map((page) =>
      fetchJson(
        `https://api.github.com/advisories?ecosystem=npm&type=reviewed&per_page=100&page=${page}`,
        headers
      )
    )
  )
  return batches.flat().filter(Boolean)
}

async function fetchWeeklyDownloads (pkgName, cache) {
  if (cache.has(pkgName)) {
    return cache.get(pkgName)
  }
  const promise = fetchJson(
    `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(pkgName)}`
  )
    .then((data) => (typeof data?.downloads === 'number' ? data.downloads : 0))
    .catch(() => 0)
  cache.set(pkgName, promise)
  return promise
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  const config = YAML.parse(
    fs.readFileSync(path.join(process.cwd(), 'patches', 'config.yaml'), 'utf8')
  )
  const sinceIso = new Date(Date.now() - opts.days * 86_400_000).toISOString()
  const advisories = await fetchAdvisories(opts.pages)
  const candidates = extractNpmCandidates(advisories, collectCoveredGhsas(config), { sinceIso })

  const downloadCache = new Map()
  const withDownloads = await Promise.all(
    candidates.map(async (candidate) => ({
      ...candidate,
      weeklyDownloads: await fetchWeeklyDownloads(candidate.packageName, downloadCache),
    }))
  )
  const enriched = withDownloads
    .filter((entry) => entry.weeklyDownloads >= opts.minWeeklyDownloads)
    .sort((left, right) => right.weeklyDownloads - left.weeklyDownloads)
  console.log(JSON.stringify(enriched.slice(0, opts.limit), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
