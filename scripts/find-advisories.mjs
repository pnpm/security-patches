import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';

export function collectCoveredGhsas(config) {
  const covered = new Set();
  const rules = config?.patchedDependencies?.rules;
  if (!rules || typeof rules !== 'object') {
    return covered;
  }
  for (const rule of Object.values(rules)) {
    if (!Array.isArray(rule?.fixes)) {
      continue;
    }
    for (const id of rule.fixes) {
      if (typeof id === 'string') {
        covered.add(id.toUpperCase());
      }
    }
  }
  return covered;
}

export function extractNpmCandidates(advisories, coveredGhsas, { sinceIso } = {}) {
  const candidates = [];
  for (const adv of advisories) {
    const ghsaId = adv?.ghsa_id;
    if (!ghsaId || coveredGhsas.has(ghsaId.toUpperCase())) {
      continue;
    }
    if (sinceIso && adv.published_at && adv.published_at < sinceIso) {
      continue;
    }
    for (const vuln of adv.vulnerabilities ?? []) {
      const pkg = vuln?.package;
      if (pkg?.ecosystem !== 'npm' || !pkg?.name) {
        continue;
      }
      candidates.push({
        ghsaId,
        severity: adv.severity ?? 'unknown',
        publishedAt: adv.published_at ?? null,
        packageName: pkg.name,
        vulnerableVersionRange: vuln.vulnerable_version_range ?? null,
        firstPatchedVersion: vuln.first_patched_version ?? null,
        summary: adv.summary ?? '',
        url: adv.html_url ?? `https://github.com/advisories/${ghsaId}`,
      });
    }
  }
  return candidates;
}

export function parseArgs(argv) {
  const opts = {
    minWeeklyDownloads: 100_000,
    limit: 25,
    pages: 2,
    days: 30,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--min-weekly-downloads' && next) {
      opts.minWeeklyDownloads = Number(next);
      i += 1;
    } else if (arg === '--limit' && next) {
      opts.limit = Number(next);
      i += 1;
    } else if (arg === '--pages' && next) {
      opts.pages = Number(next);
      i += 1;
    } else if (arg === '--days' && next) {
      opts.days = Number(next);
      i += 1;
    }
  }
  return opts;
}

async function fetchJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

async function fetchAdvisories(pages) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': '@pnpm/security-patches',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  const all = [];
  for (let page = 1; page <= pages; page += 1) {
    const url = `https://api.github.com/advisories?ecosystem=npm&type=reviewed&per_page=100&page=${page}`;
    const batch = await fetchJson(url, headers);
    if (!Array.isArray(batch) || batch.length === 0) {
      break;
    }
    all.push(...batch);
  }
  return all;
}

async function fetchWeeklyDownloads(pkgName, cache) {
  if (cache.has(pkgName)) {
    return cache.get(pkgName);
  }
  try {
    const data = await fetchJson(
      `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(pkgName)}`,
    );
    const downloads = typeof data?.downloads === 'number' ? data.downloads : 0;
    cache.set(pkgName, downloads);
    return downloads;
  } catch {
    cache.set(pkgName, 0);
    return 0;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const config = YAML.parse(
    fs.readFileSync(path.join(process.cwd(), 'patches', 'config.yaml'), 'utf8'),
  );
  const covered = collectCoveredGhsas(config);
  const sinceIso = new Date(Date.now() - opts.days * 86_400_000).toISOString();

  const advisories = await fetchAdvisories(opts.pages);
  const candidates = extractNpmCandidates(advisories, covered, { sinceIso });

  const downloadCache = new Map();
  const enriched = [];
  for (const candidate of candidates) {
    const weeklyDownloads = await fetchWeeklyDownloads(candidate.packageName, downloadCache);
    if (weeklyDownloads >= opts.minWeeklyDownloads) {
      enriched.push({ ...candidate, weeklyDownloads });
    }
  }

  enriched.sort((a, b) => b.weeklyDownloads - a.weeklyDownloads);
  console.log(JSON.stringify(enriched.slice(0, opts.limit), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
