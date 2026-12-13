import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import YAML from 'yaml';
import { parsePatchKey } from './validate.mjs';

export function selectMatchingVersions(
  versions,
  parsedKey,
  { excludedExactVersions = new Set() } = {},
) {
  const matched = versions.filter((ver) => {
    if (parsedKey.isExact) {
      return ver === parsedKey.spec;
    }
    if (excludedExactVersions.has(ver)) {
      return false;
    }
    if (parsedKey.spec === null) {
      return semver.valid(ver) !== null && semver.prerelease(ver) === null;
    }
    return semver.satisfies(ver, parsedKey.range, { includePrerelease: false });
  });
  return matched.sort(semver.compare);
}

export function collectExactVersionsByPkg(config) {
  const exactByPkg = new Map();
  const rules = config?.patchedDependencies?.rules ?? {};
  for (const patchKey of Object.keys(rules)) {
    const parsed = parsePatchKey(patchKey);
    if (!parsed.isExact) {
      continue;
    }
    const set = exactByPkg.get(parsed.name) ?? new Set();
    set.add(parsed.spec);
    exactByPkg.set(parsed.name, set);
  }
  return exactByPkg;
}

export function normalizeRepoPatchPath(rulePath) {
  if (typeof rulePath !== 'string' || rulePath.length === 0) {
    return '';
  }
  return path.posix.normalize(`patches/${rulePath.replaceAll('\\', '/')}`);
}

export function resolvePatchRepoPaths(rulePath, rootDir = null) {
  const lexical = normalizeRepoPatchPath(rulePath);
  if (!lexical) {
    return [];
  }
  const paths = new Set([lexical]);
  if (rootDir) {
    try {
      const realRoot = fs.realpathSync(rootDir);
      let current = path.resolve(realRoot, lexical);
      for (let hop = 0; hop < 40; hop += 1) {
        const rel = path.relative(realRoot, current).replaceAll(path.sep, '/');
        if (rel && !rel.startsWith('..')) {
          paths.add(rel);
        }
        if (!fs.lstatSync(current).isSymbolicLink()) {
          break;
        }
        current = path.resolve(path.dirname(current), fs.readlinkSync(current));
      }
      const realTarget = fs.realpathSync(path.resolve(rootDir, lexical));
      const rel = path.relative(realRoot, realTarget).replaceAll(path.sep, '/');
      if (rel && !rel.startsWith('..')) {
        paths.add(rel);
      }
    } catch {
      // ignore missing files in unit tests or deleted targets
    }
  }
  return [...paths];
}

export function selectTargetRules(
  currentConfig,
  baseConfig,
  { all = false, changedFiles = new Set(), rootDir = null } = {},
) {
  const currentRules = currentConfig?.patchedDependencies?.rules ?? {};
  const baseRules = baseConfig?.patchedDependencies?.rules ?? {};
  const baseExactByPkg = collectExactVersionsByPkg(baseConfig);
  const currentExactByPkg = collectExactVersionsByPkg(currentConfig);
  const selected = [];
  for (const [patchKey, rule] of Object.entries(currentRules)) {
    if (all) {
      selected.push([patchKey, rule]);
      continue;
    }
    const prevRule = baseRules[patchKey];
    const patchPaths = resolvePatchRepoPaths(rule?.path, rootDir);
    const ruleChanged = JSON.stringify(rule) !== JSON.stringify(prevRule);
    const patchFileChanged = patchPaths.some((p) => changedFiles.has(p));
    const parsed = parsePatchKey(patchKey);
    const currentExact = currentExactByPkg.get(parsed.name) ?? new Set();
    const removedExact = [...(baseExactByPkg.get(parsed.name) ?? [])].filter(
      (ver) => !currentExact.has(ver),
    );
    const expandedCoverage =
      !parsed.isExact &&
      removedExact.some((ver) => selectMatchingVersions([ver], parsed).length > 0);
    if (ruleChanged || patchFileChanged || expandedCoverage) {
      selected.push([patchKey, rule]);
    }
  }
  return selected;
}

function parseArgs(argv) {
  const opts = { all: false, base: null, maxVersions: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--base' && next) {
      opts.base = next;
      i += 1;
    } else if (arg === '--max-versions' && next) {
      opts.maxVersions = Number(next);
      i += 1;
    }
  }
  return opts;
}

function gitChangedFiles(rootDir, baseRef) {
  const out = execFileSync('git', ['diff', '--name-only', '-z', `${baseRef}...HEAD`], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  return new Set(out.split('\0').filter(Boolean));
}

function readBaseConfig(rootDir, baseRef) {
  for (const candidate of ['patches/config.yaml', 'config.yaml']) {
    try {
      const raw = execFileSync('git', ['show', `${baseRef}:${candidate}`], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return YAML.parse(raw);
    } catch {
      // try next candidate
    }
  }
  return null;
}

async function fetchPackument(pkgName, cache) {
  if (cache.has(pkgName)) {
    return cache.get(pkgName);
  }
  const encoded = pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1))}`
    : encodeURIComponent(pkgName);
  const res = await fetch(`https://registry.npmjs.org/${encoded}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching packument for ${pkgName}`);
  }
  const data = await res.json();
  cache.set(pkgName, data);
  return data;
}

/**
 * Splits out file deletions that carry no content, e.g.
 *
 *   diff --git a/dist/bundle.js b/dist/bundle.js
 *   deleted file mode 100644
 *
 * pnpm applies these by removing the file, but `git apply` rejects them, so they are
 * checked separately. The input is a latin1 string so the remaining patch stays byte-exact.
 */
export function splitContentlessDeletions(patchText) {
  const deletedPaths = [];
  const kept = [];
  const sections = patchText.split(/^(?=diff --git )/m);
  for (const section of sections) {
    const lines = section.split('\n').map((line) => line.replace(/\r$/, ''));
    const isDeletion = lines.some((line) => line.startsWith('deleted file mode '));
    const hasContent = lines.some(
      (line) => line.startsWith('@@') || line.startsWith('GIT binary patch') || line.startsWith('Binary files '),
    );
    if (!section.startsWith('diff --git a/') || !isDeletion || hasContent) {
      kept.push(section);
      continue;
    }
    const names = lines[0].slice('diff --git a/'.length);
    const filePath = names.slice(0, (names.length - ' b/'.length) / 2);
    if (names !== `${filePath} b/${filePath}`) {
      throw new Error(`Cannot parse deleted file path from "${lines[0]}"`);
    }
    deletedPaths.push(filePath);
  }
  return { deletedPaths, rest: kept.join('') };
}

function verifyDeletedFilesExist(unpackDir, deletedPaths) {
  for (const filePath of deletedPaths) {
    const resolved = path.resolve(unpackDir, filePath);
    const rel = path.relative(unpackDir, resolved);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Deleted file path escapes the package: ${filePath}`);
    }
    if (!fs.existsSync(resolved) || !fs.lstatSync(resolved).isFile()) {
      throw new Error(`Patch deletes a file that is not in the package: ${filePath}`);
    }
  }
}

async function verifyTarballApplies(tarballUrl, patchPath) {
  const res = await fetch(tarballUrl);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${tarballUrl}`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-patch-check-'));
  try {
    const tgzPath = path.join(tmpDir, 'pkg.tgz');
    const unpackDir = path.join(tmpDir, 'pkg');
    fs.mkdirSync(unpackDir);
    fs.writeFileSync(tgzPath, Buffer.from(await res.arrayBuffer()));
    execFileSync('tar', ['-xzf', tgzPath, '-C', unpackDir, '--strip-components=1']);
    const { deletedPaths, rest } = splitContentlessDeletions(fs.readFileSync(patchPath, 'latin1'));
    verifyDeletedFilesExist(unpackDir, deletedPaths);
    if (rest.includes('diff --git ') || rest.includes('--- ')) {
      const restPath = path.join(tmpDir, 'rest.patch');
      fs.writeFileSync(restPath, rest, 'latin1');
      execFileSync('git', ['apply', '--check', restPath], {
        cwd: unpackDir,
        stdio: 'pipe',
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  const rootDir = process.cwd();
  const patchesDir = path.join(rootDir, 'patches');
  const opts = parseArgs(process.argv.slice(2));
  const currentConfig = YAML.parse(
    fs.readFileSync(path.join(patchesDir, 'config.yaml'), 'utf8'),
  );
  const baseConfig = opts.base ? readBaseConfig(rootDir, opts.base) : null;
  const changedFiles = opts.base ? gitChangedFiles(rootDir, opts.base) : new Set();

  const targets = selectTargetRules(currentConfig, baseConfig, {
    all: opts.all || !opts.base,
    changedFiles,
    rootDir,
  });

  if (targets.length === 0) {
    console.log('No changed patch rules to verify.');
    return;
  }

  const packumentCache = new Map();
  const exactVersionsByPkg = collectExactVersionsByPkg(currentConfig);
  const failures = [];

  for (const [patchKey, rule] of targets) {
    const parsed = parsePatchKey(patchKey);
    const patchPath = path.resolve(patchesDir, rule.path);
    const packument = await fetchPackument(parsed.name, packumentCache);
    const allVersions = Object.keys(packument.versions ?? {});
    const allMatched = selectMatchingVersions(allVersions, parsed);
    if (allMatched.length === 0) {
      failures.push(`${patchKey}: no published npm versions match "${parsed.spec ?? '*'}"`);
      continue;
    }
    const excluded = exactVersionsByPkg.get(parsed.name) ?? new Set();
    const matched = parsed.isExact
      ? allMatched
      : allMatched.filter((ver) => !excluded.has(ver));
    if (matched.length === 0) {
      console.log(`SKIP ${patchKey} (all matching versions are covered by exact rules)`);
      continue;
    }
    const versionsToCheck = opts.maxVersions ? matched.slice(-opts.maxVersions) : matched;
    if (opts.maxVersions && matched.length > opts.maxVersions) {
      console.log(`Sampling ${versionsToCheck.length}/${matched.length} versions for ${patchKey}`);
    }
    for (const version of versionsToCheck) {
      const tarballUrl = packument.versions?.[version]?.dist?.tarball;
      if (!tarballUrl) {
        failures.push(`${patchKey} (${version}): missing tarball URL`);
        continue;
      }
      try {
        await verifyTarballApplies(tarballUrl, patchPath);
        console.log(`PASS ${patchKey} -> ${parsed.name}@${version}`);
      } catch (err) {
        const stderr = err.stderr ? String(err.stderr).trim() : err.message;
        failures.push(`${patchKey} (${parsed.name}@${version}): ${stderr}`);
      }
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`FAIL ${failure}`);
    }
    process.exit(1);
  }
  console.log(`Verified ${targets.length} patch rule(s) cleanly.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
