import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import semver from 'semver'
import YAML from 'yaml'

import { listPackageDirs } from './build-config.mjs'

const GHSA_RE = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i
const ALLOWED_RULE_KEYS = new Set(['path', 'fixes', 'unused'])
const ALLOWED_PKG_CONFIG_KEYS = new Set(['rules'])

function isInsideDir (parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function collectPatchFiles (dirPath, rootPatchesDir, out = []) {
  if (!fs.existsSync(dirPath)) {
    return out
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectPatchFiles(fullPath, rootPatchesDir, out)
    } else if (entry.isFile() && entry.name !== '.gitkeep' && entry.name !== 'config.yaml') {
      out.push(path.relative(rootPatchesDir, fullPath))
    }
  }
  return out
}

function validatePackageJson (rootDir, errors) {
  const pkgPath = path.join(rootDir, 'package.json')
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    errors.push(`Failed to read package.json: ${err.message}`)
    return
  }

  if (pkg?.pnpm?.config !== './patches/config.yaml') {
    errors.push('package.json must set "pnpm.config" to "./patches/config.yaml".')
  }
  const files = Array.isArray(pkg?.files) ? pkg.files : []
  if (!files.some((entry) => entry === 'patches' || entry === 'patches/')) {
    errors.push('package.json "files" must include "patches".')
  }
  if (pkg?.dependencies && Object.keys(pkg.dependencies).length > 0) {
    errors.push('package.json must not declare runtime "dependencies".')
  }
}

function validateRulePath (patchKey, rulePath, context, errors) {
  if (typeof rulePath !== 'string' || rulePath.length === 0) {
    errors.push(`Rule "${patchKey}" must specify a non-empty string "path".`)
    return
  }
  const { patchesDir, pkgDir, pkgName, referencedPatches } = context
  const resolved = path.resolve(pkgDir, rulePath)
  if (!isInsideDir(pkgDir, resolved)) {
    errors.push(`Rule "${patchKey}" path "${rulePath}" must live in patches/${pkgName}/.`)
    return
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    errors.push(`Rule "${patchKey}" patch file does not exist: ${rulePath}`)
    return
  }
  const realPatchesDir = fs.realpathSync(patchesDir)
  const realPatchPath = fs.realpathSync(resolved)
  if (!isInsideDir(realPatchesDir, realPatchPath)) {
    errors.push(`Rule "${patchKey}" patch file symlink escapes patches/: ${rulePath}`)
  }
  const content = fs.readFileSync(realPatchPath, 'utf8')
  if (content.trim().length === 0 || (!content.includes('--- ') && !content.includes('diff --git '))) {
    errors.push(`Rule "${patchKey}" patch file "${rulePath}" does not look like a unified diff.`)
  }
  referencedPatches.add(path.relative(realPatchesDir, realPatchPath))
}

function validateRuleFixes (patchKey, fixes, errors) {
  if (!Array.isArray(fixes) || fixes.length === 0) {
    errors.push(`Rule "${patchKey}" must declare a non-empty "fixes" array of GHSA IDs.`)
    return
  }
  for (const id of fixes) {
    if (typeof id !== 'string' || !GHSA_RE.test(id)) {
      errors.push(`Rule "${patchKey}" has invalid GHSA ID "${id}".`)
    }
  }
}

function validateRule (patchKey, rule, context, errors) {
  if (!patchKey || typeof patchKey !== 'string') {
    errors.push('rules keys must be non-empty strings.')
    return
  }
  const parsed = parsePatchKey(patchKey)
  if (parsed.name !== context.pkgName) {
    errors.push(
      `Rule "${patchKey}" in patches/${context.pkgName}/config.yaml must target "${context.pkgName}".`
    )
  }
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    errors.push(`Rule "${patchKey}" must be an object with "path" and "fixes".`)
    return
  }
  for (const key of Object.keys(rule)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      errors.push(`Rule "${patchKey}" has unsupported field "${key}".`)
    }
  }
  validateRulePath(patchKey, rule.path, context, errors)
  validateRuleFixes(patchKey, rule.fixes, errors)
}

export function parsePatchKey (patchKey) {
  const at = patchKey.lastIndexOf('@')
  if (at <= 0) {
    return { name: patchKey, spec: null, isExact: false, range: '*' }
  }
  const name = patchKey.slice(0, at)
  const spec = patchKey.slice(at + 1)
  const exact = semver.valid(spec)
  if (exact) {
    return { name, spec: exact, isExact: true, range: exact }
  }
  const range = semver.validRange(spec)
  return { name, spec, isExact: false, range }
}

function collectRangeRule (patchKey, rangeRulesByPkg, errors) {
  if (!patchKey || typeof patchKey !== 'string') {
    return
  }
  const parsed = parsePatchKey(patchKey)
  if (parsed.spec !== null && parsed.range === null) {
    errors.push(`Rule "${patchKey}" has invalid semver specifier "${parsed.spec}".`)
    return
  }
  if (parsed.isExact || parsed.spec === null) {
    return
  }
  const list = rangeRulesByPkg.get(parsed.name) ?? []
  list.push({ patchKey, range: parsed.range })
  rangeRulesByPkg.set(parsed.name, list)
}

function findOverlappingPair (pkgName, rules, errors) {
  for (let index = 0; index < rules.length; index += 1) {
    for (let otherIndex = index + 1; otherIndex < rules.length; otherIndex += 1) {
      if (semver.intersects(rules[index].range, rules[otherIndex].range)) {
        errors.push(
          `Overlapping semver ranges for "${pkgName}": "${rules[index].patchKey}" and "${rules[otherIndex].patchKey}".`
        )
      }
    }
  }
}

function validateNoOverlappingRanges (rangeRulesByPkg, errors) {
  for (const [pkgName, rules] of rangeRulesByPkg.entries()) {
    findOverlappingPair(pkgName, rules, errors)
  }
}

function readPackageConfigYaml (pkgDir, pkgName, errors) {
  const configPath = path.join(pkgDir, 'config.yaml')
  if (!fs.existsSync(configPath)) {
    errors.push(`Missing patches/${pkgName}/config.yaml.`)
    return { ok: false, config: null }
  }
  try {
    return { ok: true, config: YAML.parse(fs.readFileSync(configPath, 'utf8')) }
  } catch (err) {
    errors.push(`Failed to parse patches/${pkgName}/config.yaml: ${err.message}`)
    return { ok: false, config: null }
  }
}

function validatePackageConfig (pkgDir, pkgName, state, errors) {
  const { ok, config } = readPackageConfigYaml(pkgDir, pkgName, errors)
  if (!ok) {
    return
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    errors.push(`patches/${pkgName}/config.yaml must define a "rules" mapping.`)
    return
  }
  for (const key of Object.keys(config)) {
    if (!ALLOWED_PKG_CONFIG_KEYS.has(key)) {
      errors.push(`patches/${pkgName}/config.yaml has unsupported field "${key}".`)
    }
  }
  if (!config.rules || typeof config.rules !== 'object' || Array.isArray(config.rules)) {
    errors.push(`patches/${pkgName}/config.yaml "rules" must be a mapping.`)
    return
  }
  const context = { ...state, pkgDir, pkgName }
  for (const [patchKey, rule] of Object.entries(config.rules)) {
    validateRule(patchKey, rule, context, errors)
    collectRangeRule(patchKey, state.rangeRulesByPkg, errors)
  }
}

function checkUnreferencedPatches (patchesDir, referencedPatches, errors) {
  if (!fs.existsSync(patchesDir)) {
    return
  }
  const realPatchesDir = fs.realpathSync(patchesDir)
  for (const relPatch of collectPatchFiles(realPatchesDir, realPatchesDir)) {
    if (!referencedPatches.has(relPatch)) {
      errors.push(`Unreferenced patch file in patches/: ${relPatch}`)
    }
  }
}

export function validateRepo (rootDir = process.cwd()) {
  const errors = []
  validatePackageJson(rootDir, errors)

  const patchesDir = path.join(rootDir, 'patches')
  const pkgDirs = listPackageDirs(patchesDir)
  if (pkgDirs.length === 0) {
    errors.push('patches/ must contain at least one package directory with config.yaml.')
    return errors
  }

  const state = {
    patchesDir,
    referencedPatches: new Set(),
    rangeRulesByPkg: new Map(),
  }
  for (const { pkgName, pkgDir } of pkgDirs) {
    validatePackageConfig(pkgDir, pkgName, state, errors)
  }
  validateNoOverlappingRanges(state.rangeRulesByPkg, errors)
  checkUnreferencedPatches(patchesDir, state.referencedPatches, errors)
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = validateRepo()
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`ERROR: ${err}`)
    }
    throw new Error(`Validation failed (${errors.length} error(s)).`)
  }
  console.log('Validation passed.')
}
