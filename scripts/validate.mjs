import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import semver from 'semver'
import YAML from 'yaml'

const GHSA_RE = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i
const ALLOWED_RULE_KEYS = new Set(['path', 'fixes', 'unused'])

function isInsideDir (parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function collectPatchFiles (dirPath, rootPatchesDir, out = []) {
  if (!fs.existsSync(dirPath)) {
    return out
  }
  const configFile = path.join(rootPatchesDir, 'config.yaml')
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectPatchFiles(fullPath, rootPatchesDir, out)
    } else if (entry.isFile() && entry.name !== '.gitkeep' && fullPath !== configFile) {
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

function validateRulePath (patchKey, rulePath, patchesDir, referencedPatches, errors) {
  if (typeof rulePath !== 'string' || rulePath.length === 0) {
    errors.push(`Rule "${patchKey}" must specify a non-empty string "path".`)
    return
  }
  const parsed = parsePatchKey(patchKey)
  const expectedPkgDir = path.join(patchesDir, ...parsed.name.split('/'))
  const resolved = path.resolve(patchesDir, rulePath)
  if (!isInsideDir(patchesDir, resolved)) {
    errors.push(`Rule "${patchKey}" path "${rulePath}" must stay inside patches/.`)
    return
  }
  if (!isInsideDir(expectedPkgDir, resolved)) {
    errors.push(`Rule "${patchKey}" path "${rulePath}" must live in patches/${parsed.name}/.`)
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

function validateRule (patchKey, rule, patchesDir, referencedPatches, errors) {
  if (!patchKey || typeof patchKey !== 'string') {
    errors.push('patchedDependencies.rules keys must be non-empty strings.')
    return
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
  validateRulePath(patchKey, rule.path, patchesDir, referencedPatches, errors)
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

function readConfigYaml (rootDir, errors) {
  const configPath = path.join(rootDir, 'patches', 'config.yaml')
  try {
    return { ok: true, config: YAML.parse(fs.readFileSync(configPath, 'utf8')) }
  } catch (err) {
    errors.push(`Failed to parse patches/config.yaml: ${err.message}`)
    return { ok: false, config: null }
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

  const { ok, config } = readConfigYaml(rootDir, errors)
  if (!ok) {
    return errors
  }
  const patched = config?.patchedDependencies
  if (!patched || typeof patched !== 'object' || Array.isArray(patched)) {
    errors.push('config.yaml must define a "patchedDependencies" object.')
    return errors
  }
  if (patched.unused !== 'ignore') {
    errors.push('config.yaml "patchedDependencies.unused" must be "ignore".')
  }
  if (!patched.rules || typeof patched.rules !== 'object' || Array.isArray(patched.rules)) {
    errors.push('config.yaml "patchedDependencies.rules" must be a mapping.')
    return errors
  }

  const patchesDir = path.join(rootDir, 'patches')
  const referencedPatches = new Set()
  const rangeRulesByPkg = new Map()
  for (const [patchKey, rule] of Object.entries(patched.rules)) {
    validateRule(patchKey, rule, patchesDir, referencedPatches, errors)
    collectRangeRule(patchKey, rangeRulesByPkg, errors)
  }
  validateNoOverlappingRanges(rangeRulesByPkg, errors)
  checkUnreferencedPatches(patchesDir, referencedPatches, errors)
  return errors
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = validateRepo()
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`Error: ${error}`)
    }
    throw new Error(`Validation failed with ${errors.length} error(s).`)
  }
  console.log('Validation passed.')
}
