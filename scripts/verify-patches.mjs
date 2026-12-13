import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import semver from 'semver'
import YAML from 'yaml'

import { loadMergedConfig, mergePackageConfigs } from './build-config.mjs'
import { parsePatchKey } from './validate.mjs'

export function selectMatchingVersions (
  versions,
  parsedKey,
  { excludedExactVersions = new Set() } = {}
) {
  const matched = versions.filter((ver) => {
    if (parsedKey.isExact) {
      return ver === parsedKey.spec
    }
    if (excludedExactVersions.has(ver)) {
      return false
    }
    if (parsedKey.spec === null) {
      return semver.valid(ver) !== null && semver.prerelease(ver) === null
    }
    return semver.satisfies(ver, parsedKey.range, { includePrerelease: false })
  })
  return matched.sort(semver.compare)
}

export function collectExactVersionsByPkg (config) {
  const exactByPkg = new Map()
  const rules = config?.patchedDependencies?.rules ?? {}
  for (const patchKey of Object.keys(rules)) {
    const parsed = parsePatchKey(patchKey)
    if (!parsed.isExact) {
      continue
    }
    const set = exactByPkg.get(parsed.name) ?? new Set()
    set.add(parsed.spec)
    exactByPkg.set(parsed.name, set)
  }
  return exactByPkg
}

export function normalizeRepoPatchPath (rulePath) {
  if (typeof rulePath !== 'string' || rulePath.length === 0) {
    return ''
  }
  return path.posix.normalize(`patches/${rulePath.replaceAll('\\', '/')}`)
}

function walkSymlinkChain (realRoot, lexical, paths) {
  let current = path.resolve(realRoot, lexical)
  for (let hop = 0; hop < 40; hop += 1) {
    const rel = path.relative(realRoot, current).replaceAll(path.sep, '/')
    if (rel && !rel.startsWith('..')) {
      paths.add(rel)
    }
    if (!fs.lstatSync(current).isSymbolicLink()) {
      break
    }
    current = path.resolve(path.dirname(current), fs.readlinkSync(current))
  }
}

export function resolvePatchRepoPaths (rulePath, rootDir = null) {
  const lexical = normalizeRepoPatchPath(rulePath)
  if (!lexical) {
    return []
  }
  const paths = new Set([lexical])
  if (!rootDir) {
    return [...paths]
  }
  try {
    const realRoot = fs.realpathSync(rootDir)
    walkSymlinkChain(realRoot, lexical, paths)
    const realTarget = fs.realpathSync(path.resolve(rootDir, lexical))
    const rel = path.relative(realRoot, realTarget).replaceAll(path.sep, '/')
    if (rel && !rel.startsWith('..')) {
      paths.add(rel)
    }
  } catch {
    // ignore missing files in unit tests or deleted targets
  }
  return [...paths]
}

function isRuleSelected (patchKey, rule, context) {
  const { baseRules, changedFiles, rootDir, baseExactByPkg, currentExactByPkg } = context
  const prevRule = baseRules[patchKey]
  if (JSON.stringify(rule) !== JSON.stringify(prevRule)) {
    return true
  }
  const patchPaths = resolvePatchRepoPaths(rule?.path, rootDir)
  if (patchPaths.some((patchPath) => changedFiles.has(patchPath))) {
    return true
  }
  const parsed = parsePatchKey(patchKey)
  if (parsed.isExact) {
    return false
  }
  const currentExact = currentExactByPkg.get(parsed.name) ?? new Set()
  const removedExact = [...(baseExactByPkg.get(parsed.name) ?? [])].filter(
    (ver) => !currentExact.has(ver)
  )
  return removedExact.some((ver) => selectMatchingVersions([ver], parsed).length > 0)
}

export function selectTargetRules (
  currentConfig,
  baseConfig,
  { all = false, changedFiles = new Set(), rootDir = null } = {}
) {
  const currentRules = currentConfig?.patchedDependencies?.rules ?? {}
  if (all) {
    return Object.entries(currentRules)
  }
  const context = {
    baseRules: baseConfig?.patchedDependencies?.rules ?? {},
    changedFiles,
    rootDir,
    baseExactByPkg: collectExactVersionsByPkg(baseConfig),
    currentExactByPkg: collectExactVersionsByPkg(currentConfig),
  }
  return Object.entries(currentRules).filter(([patchKey, rule]) =>
    isRuleSelected(patchKey, rule, context)
  )
}

function parseArgs (argv) {
  const opts = { all: false, base: null, maxVersions: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === '--all') {
      opts.all = true
    } else if (arg === '--base' && next) {
      opts.base = next
      index += 1
    } else if (arg === '--max-versions' && next) {
      opts.maxVersions = Number(next)
      index += 1
    }
  }
  return opts
}

function gitChangedFiles (rootDir, baseRef) {
  const out = execFileSync('git', ['diff', '--name-only', '-z', `${baseRef}...HEAD`], {
    cwd: rootDir,
    encoding: 'utf8',
  })
  return new Set(out.split('\0').filter(Boolean))
}

function readGitFile (rootDir, baseRef, filePath) {
  return execFileSync('git', ['show', `${baseRef}:${filePath}`], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

function readBasePackageConfigs (rootDir, baseRef) {
  try {
    const out = execFileSync('git', ['ls-tree', '-r', '--name-only', baseRef, 'patches'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const entries = []
    for (const filePath of out.split('\n').filter(Boolean)) {
      if (!filePath.endsWith('/config.yaml') || filePath === 'patches/config.yaml') {
        continue
      }
      const pkgName = filePath.slice('patches/'.length, -'/config.yaml'.length)
      entries.push({ pkgName, config: YAML.parse(readGitFile(rootDir, baseRef, filePath)) })
    }
    return entries.length > 0 ? mergePackageConfigs(entries) : null
  } catch {
    return null
  }
}

function readBaseConfig (rootDir, baseRef) {
  const perPkg = readBasePackageConfigs(rootDir, baseRef)
  if (perPkg) {
    return perPkg
  }
  for (const candidate of ['patches/config.yaml', 'config.yaml']) {
    try {
      return YAML.parse(readGitFile(rootDir, baseRef, candidate))
    } catch {
      // try next candidate
    }
  }
  return null
}

async function fetchPackument (pkgName, cache) {
  if (cache.has(pkgName)) {
    return cache.get(pkgName)
  }
  const encoded = pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1))}`
    : encodeURIComponent(pkgName)
  const promise = fetch(`https://registry.npmjs.org/${encoded}`, {
    headers: { Accept: 'application/json' },
  }).then(async (res) => {
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching packument for ${pkgName}`)
    }
    return res.json()
  })
  cache.set(pkgName, promise)
  return promise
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
export function splitContentlessDeletions (patchText) {
  const deletedPaths = []
  const kept = []
  const sections = patchText.split(/^(?=diff --git )/m)
  for (const section of sections) {
    const lines = section.split('\n').map((line) => line.replace(/\r$/, ''))
    const isDeletion = lines.some((line) => line.startsWith('deleted file mode '))
    const hasContent = lines.some(
      (line) => line.startsWith('@@') || line.startsWith('GIT binary patch') || line.startsWith('Binary files ')
    )
    if (!section.startsWith('diff --git a/') || !isDeletion || hasContent) {
      kept.push(section)
      continue
    }
    const names = lines[0].slice('diff --git a/'.length)
    const filePath = names.slice(0, (names.length - ' b/'.length) / 2)
    if (names !== `${filePath} b/${filePath}`) {
      throw new Error(`Cannot parse deleted file path from "${lines[0]}"`)
    }
    deletedPaths.push(filePath)
  }
  return { deletedPaths, rest: kept.join('') }
}

function verifyDeletedFilesExist (unpackDir, deletedPaths) {
  for (const filePath of deletedPaths) {
    const resolved = path.resolve(unpackDir, filePath)
    const rel = path.relative(unpackDir, resolved)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Deleted file path escapes the package: ${filePath}`)
    }
    if (!fs.existsSync(resolved) || !fs.lstatSync(resolved).isFile()) {
      throw new Error(`Patch deletes a file that is not in the package: ${filePath}`)
    }
  }
}

async function verifyTarballApplies (tarballUrl, patchPath) {
  const res = await fetch(tarballUrl)
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${tarballUrl}`)
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-patch-check-'))
  try {
    const tgzPath = path.join(tmpDir, 'pkg.tgz')
    const unpackDir = path.join(tmpDir, 'pkg')
    fs.mkdirSync(unpackDir)
    fs.writeFileSync(tgzPath, Buffer.from(await res.arrayBuffer()))
    execFileSync('tar', ['-xzf', tgzPath, '-C', unpackDir, '--strip-components=1'])
    const { deletedPaths, rest } = splitContentlessDeletions(fs.readFileSync(patchPath, 'latin1'))
    verifyDeletedFilesExist(unpackDir, deletedPaths)
    if (rest.includes('diff --git ') || rest.includes('--- ')) {
      const restPath = path.join(tmpDir, 'rest.patch')
      fs.writeFileSync(restPath, rest, 'latin1')
      execFileSync('git', ['apply', '--check', restPath], {
        cwd: unpackDir,
        stdio: 'pipe',
      })
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function verifySingleVersion (patchKey, parsed, version, packument, patchPath) {
  const tarballUrl = packument.versions?.[version]?.dist?.tarball
  if (!tarballUrl) {
    return `${patchKey} (${version}): missing tarball URL`
  }
  try {
    await verifyTarballApplies(tarballUrl, patchPath)
    console.log(`PASS ${patchKey} -> ${parsed.name}@${version}`)
    return null
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : err.message
    return `${patchKey} (${parsed.name}@${version}): ${stderr}`
  }
}

async function verifyTargetRule (patchKey, rule, state) {
  const parsed = parsePatchKey(patchKey)
  const patchPath = path.resolve(state.patchesDir, rule.path)
  const packument = await fetchPackument(parsed.name, state.packumentCache)
  const allVersions = Object.keys(packument.versions ?? {})
  const allMatched = selectMatchingVersions(allVersions, parsed)
  if (allMatched.length === 0) {
    return [`${patchKey}: no published npm versions match "${parsed.spec ?? '*'}"`]
  }
  const excluded = state.exactVersionsByPkg.get(parsed.name) ?? new Set()
  const matched = parsed.isExact ? allMatched : allMatched.filter((ver) => !excluded.has(ver))
  if (matched.length === 0) {
    console.log(`SKIP ${patchKey} (all matching versions are covered by exact rules)`)
    return []
  }
  const versionsToCheck = state.opts.maxVersions ? matched.slice(-state.opts.maxVersions) : matched
  if (state.opts.maxVersions && matched.length > state.opts.maxVersions) {
    console.log(`Sampling ${versionsToCheck.length}/${matched.length} versions for ${patchKey}`)
  }
  const results = await Promise.all(
    versionsToCheck.map((version) =>
      verifySingleVersion(patchKey, parsed, version, packument, patchPath)
    )
  )
  return results.filter(Boolean)
}

async function main () {
  const rootDir = process.cwd()
  const patchesDir = path.join(rootDir, 'patches')
  const opts = parseArgs(process.argv.slice(2))
  const currentConfig = loadMergedConfig(rootDir)
  const targets = selectTargetRules(
    currentConfig,
    opts.base ? readBaseConfig(rootDir, opts.base) : null,
    {
      all: opts.all || !opts.base,
      changedFiles: opts.base ? gitChangedFiles(rootDir, opts.base) : new Set(),
      rootDir,
    }
  )
  if (targets.length === 0) {
    console.log('No changed patch rules to verify.')
    return
  }
  const state = {
    patchesDir,
    opts,
    packumentCache: new Map(),
    exactVersionsByPkg: collectExactVersionsByPkg(currentConfig),
  }
  const failures = (
    await Promise.all(targets.map(([patchKey, rule]) => verifyTargetRule(patchKey, rule, state)))
  ).flat()
  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`FAIL ${failure}`)
    }
    throw new Error(`Patch verification failed (${failures.length} failure(s)).`)
  }
  console.log(`Verified ${targets.length} patch rule(s) cleanly.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
