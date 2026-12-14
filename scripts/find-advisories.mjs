import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { loadMergedConfig } from './build-config.mjs'

const DOWNLOAD_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const BULK_BATCH_SIZE = 128
const SCOPED_CONCURRENCY = 4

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

function defaultDownloadsCachePath () {
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(cacheRoot, 'security-patches', 'downloads-cache.json')
}

export function loadDownloadsCache (cachePath = defaultDownloadsCachePath()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function saveDownloadsCache (cache, cachePath = defaultDownloadsCachePath()) {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true })
    const tmpPath = `${cachePath}.${process.pid}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(cache), 'utf8')
    fs.renameSync(tmpPath, cachePath)
  } catch {
    // best-effort cache persistence
  }
}

export function getCachedDownloads (cache, pkgName, now = Date.now(), ttlMs = DOWNLOAD_CACHE_TTL_MS) {
  const entry = cache?.[pkgName]
  if (!entry || typeof entry.downloads !== 'number' || typeof entry.fetchedAt !== 'number') {
    return null
  }
  return now - entry.fetchedAt < ttlMs ? entry.downloads : null
}

function chunkArray (items, size) {
  const chunks = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

async function fetchJson (url, headers = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers })
  if (!res.ok) {
    const error = new Error(`HTTP ${res.status} for ${url}`)
    error.status = res.status
    throw error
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

async function fetchSingleDownloads (pkgName, fetchImpl) {
  try {
    const data = await fetchJson(
      `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(pkgName)}`,
      {},
      fetchImpl
    )
    return typeof data?.downloads === 'number' ? data.downloads : null
  } catch {
    return null
  }
}

async function fetchBulkDownloads (pkgNames, fetchImpl) {
  if (pkgNames.length === 1) {
    const single = await fetchSingleDownloads(pkgNames[0], fetchImpl)
    return single === null ? {} : { [pkgNames[0]]: single }
  }
  try {
    const joined = pkgNames.map((pkgName) => encodeURIComponent(pkgName)).join(',')
    const data = await fetchJson(
      `https://api.npmjs.org/downloads/point/last-week/${joined}`,
      {},
      fetchImpl
    )
    const results = {}
    for (const pkgName of pkgNames) {
      const downloads = data?.[pkgName]?.downloads
      if (typeof downloads === 'number') {
        results[pkgName] = downloads
      }
    }
    return results
  } catch {
    return {}
  }
}

async function runPool (items, concurrency, worker) {
  const queue = [...items]
  async function next () {
    if (queue.length === 0) {
      return
    }
    await worker(queue.shift())
    await next()
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()))
}

export async function resolveWeeklyDownloads (
  pkgNames,
  { cache = {}, now = Date.now(), ttlMs = DOWNLOAD_CACHE_TTL_MS, fetchImpl = fetch } = {}
) {
  const resolved = new Map()
  const missingUnscoped = []
  const missingScoped = []
  for (const pkgName of new Set(pkgNames)) {
    const cached = getCachedDownloads(cache, pkgName, now, ttlMs)
    if (cached !== null) {
      resolved.set(pkgName, cached)
    } else if (pkgName.startsWith('@')) {
      missingScoped.push(pkgName)
    } else {
      missingUnscoped.push(pkgName)
    }
  }
  const bulkResults = await Promise.all(
    chunkArray(missingUnscoped, BULK_BATCH_SIZE).map((batch) => fetchBulkDownloads(batch, fetchImpl))
  )
  for (const batchResult of bulkResults) {
    for (const [pkgName, downloads] of Object.entries(batchResult)) {
      cache[pkgName] = { downloads, fetchedAt: now }
      resolved.set(pkgName, downloads)
    }
  }
  await runPool(missingScoped, SCOPED_CONCURRENCY, async (pkgName) => {
    const downloads = await fetchSingleDownloads(pkgName, fetchImpl)
    if (downloads !== null) {
      cache[pkgName] = { downloads, fetchedAt: now }
      resolved.set(pkgName, downloads)
    }
  })
  return resolved
}

async function loadDownloadsForCandidates (candidates) {
  const cachePath = defaultDownloadsCachePath()
  const cache = loadDownloadsCache(cachePath)
  const beforeCount = Object.keys(cache).length
  const downloadsByPkg = await resolveWeeklyDownloads(
    candidates.map((candidate) => candidate.packageName),
    { cache }
  )
  if (Object.keys(cache).length !== beforeCount || candidates.length > 0) {
    saveDownloadsCache(cache, cachePath)
  }
  return downloadsByPkg
}

async function main () {
  const opts = parseArgs(process.argv.slice(2))
  const config = loadMergedConfig(process.cwd())
  const sinceIso = new Date(Date.now() - opts.days * 86_400_000).toISOString()
  const advisories = await fetchAdvisories(opts.pages)
  const candidates = extractNpmCandidates(advisories, collectCoveredGhsas(config), { sinceIso })
  const downloadsByPkg = await loadDownloadsForCandidates(candidates)

  const enriched = candidates
    .map((candidate) => ({
      ...candidate,
      weeklyDownloads: downloadsByPkg.get(candidate.packageName) ?? 0,
    }))
    .filter((entry) => entry.weeklyDownloads >= opts.minWeeklyDownloads)
    .sort((left, right) => right.weeklyDownloads - left.weeklyDownloads)
  console.log(JSON.stringify(enriched.slice(0, opts.limit), null, 2))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
