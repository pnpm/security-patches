import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import semver from 'semver';
import YAML from 'yaml';

const GHSA_RE = /^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const ALLOWED_RULE_KEYS = new Set(['path', 'fixes', 'unused']);

function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function collectPatchFiles(dirPath, rootPatchesDir, out = []) {
  if (!fs.existsSync(dirPath)) {
    return out;
  }
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectPatchFiles(fullPath, rootPatchesDir, out);
    } else if (entry.isFile() && entry.name !== '.gitkeep' && fullPath !== path.join(rootPatchesDir, 'config.yaml')) {
      out.push(path.relative(rootPatchesDir, fullPath));
    }
  }
  return out;
}

function validatePackageJson(rootDir, errors) {
  const pkgPath = path.join(rootDir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    errors.push(`Failed to read package.json: ${err.message}`);
    return;
  }

  if (pkg?.pnpm?.config !== './patches/config.yaml') {
    errors.push('package.json must set "pnpm.config" to "./patches/config.yaml".');
  }
  const files = Array.isArray(pkg?.files) ? pkg.files : [];
  if (!files.some((entry) => entry === 'patches' || entry === 'patches/')) {
    errors.push('package.json "files" must include "patches".');
  }
  if (pkg?.dependencies && Object.keys(pkg.dependencies).length > 0) {
    errors.push('package.json must not declare runtime "dependencies".');
  }
}

function validateRule(patchKey, rule, rootDir, patchesDir, referencedPatches, errors) {
  if (!patchKey || typeof patchKey !== 'string') {
    errors.push('patchedDependencies.rules keys must be non-empty strings.');
    return;
  }
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
    errors.push(`Rule "${patchKey}" must be an object with "path" and "fixes".`);
    return;
  }
  for (const key of Object.keys(rule)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      errors.push(`Rule "${patchKey}" has unsupported field "${key}".`);
    }
  }

  if (typeof rule.path !== 'string' || rule.path.length === 0) {
    errors.push(`Rule "${patchKey}" must specify a non-empty string "path".`);
  } else {
    const parsed = parsePatchKey(patchKey);
    const expectedPkgDir = path.join(patchesDir, ...parsed.name.split('/'));
    const resolved = path.resolve(patchesDir, rule.path);
    if (!isInsideDir(patchesDir, resolved)) {
      errors.push(`Rule "${patchKey}" path "${rule.path}" must stay inside patches/.`);
    } else if (!isInsideDir(expectedPkgDir, resolved)) {
      errors.push(
        `Rule "${patchKey}" path "${rule.path}" must live in patches/${parsed.name}/.`,
      );
    } else if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      errors.push(`Rule "${patchKey}" patch file does not exist: ${rule.path}`);
    } else {
      const realPatchesDir = fs.realpathSync(patchesDir);
      const realPatchPath = fs.realpathSync(resolved);
      if (!isInsideDir(realPatchesDir, realPatchPath)) {
        errors.push(`Rule "${patchKey}" patch file symlink escapes patches/: ${rule.path}`);
      }
      const content = fs.readFileSync(realPatchPath, 'utf8');
      if (content.trim().length === 0 || (!content.includes('--- ') && !content.includes('diff --git '))) {
        errors.push(`Rule "${patchKey}" patch file "${rule.path}" does not look like a unified diff.`);
      }
      referencedPatches.add(path.relative(realPatchesDir, realPatchPath));
    }
  }

  if (!Array.isArray(rule.fixes) || rule.fixes.length === 0) {
    errors.push(`Rule "${patchKey}" must declare a non-empty "fixes" array of GHSA IDs.`);
  } else {
    for (const id of rule.fixes) {
      if (typeof id !== 'string' || !GHSA_RE.test(id)) {
        errors.push(`Rule "${patchKey}" has invalid GHSA ID "${id}".`);
      }
    }
  }
}

export function parsePatchKey(patchKey) {
  const at = patchKey.lastIndexOf('@');
  if (at <= 0) {
    return { name: patchKey, spec: null, isExact: false, range: '*' };
  }
  const name = patchKey.slice(0, at);
  const spec = patchKey.slice(at + 1);
  const exact = semver.valid(spec);
  if (exact) {
    return { name, spec: exact, isExact: true, range: exact };
  }
  const range = semver.validRange(spec);
  return { name, spec, isExact: false, range };
}

function collectRangeRule(patchKey, rangeRulesByPkg, errors) {
  if (!patchKey || typeof patchKey !== 'string') {
    return;
  }
  const parsed = parsePatchKey(patchKey);
  if (parsed.spec !== null && parsed.range === null) {
    errors.push(`Rule "${patchKey}" has invalid semver specifier "${parsed.spec}".`);
    return;
  }
  if (parsed.isExact || parsed.spec === null) {
    return;
  }
  const list = rangeRulesByPkg.get(parsed.name) ?? [];
  list.push({ patchKey, range: parsed.range });
  rangeRulesByPkg.set(parsed.name, list);
}

function validateNoOverlappingRanges(rangeRulesByPkg, errors) {
  for (const [pkgName, rules] of rangeRulesByPkg.entries()) {
    for (let i = 0; i < rules.length; i += 1) {
      for (let j = i + 1; j < rules.length; j += 1) {
        if (semver.intersects(rules[i].range, rules[j].range)) {
          errors.push(
            `Overlapping semver ranges for "${pkgName}": "${rules[i].patchKey}" and "${rules[j].patchKey}".`,
          );
        }
      }
    }
  }
}

export function validateRepo(rootDir = process.cwd()) {
  const errors = [];
  validatePackageJson(rootDir, errors);

  const configPath = path.join(rootDir, 'patches', 'config.yaml');
  let config;
  try {
    config = YAML.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    errors.push(`Failed to parse patches/config.yaml: ${err.message}`);
    return errors;
  }

  const patched = config?.patchedDependencies;
  if (!patched || typeof patched !== 'object' || Array.isArray(patched)) {
    errors.push('config.yaml must define a "patchedDependencies" object.');
    return errors;
  }
  if (patched.unused !== 'ignore') {
    errors.push('config.yaml "patchedDependencies.unused" must be "ignore".');
  }
  if (!patched.rules || typeof patched.rules !== 'object' || Array.isArray(patched.rules)) {
    errors.push('config.yaml "patchedDependencies.rules" must be a mapping.');
    return errors;
  }

  const patchesDir = path.join(rootDir, 'patches');
  const referencedPatches = new Set();
  const rangeRulesByPkg = new Map();
  for (const [patchKey, rule] of Object.entries(patched.rules)) {
    validateRule(patchKey, rule, rootDir, patchesDir, referencedPatches, errors);
    collectRangeRule(patchKey, rangeRulesByPkg, errors);
  }
  validateNoOverlappingRanges(rangeRulesByPkg, errors);

  if (fs.existsSync(patchesDir)) {
    const realPatchesDir = fs.realpathSync(patchesDir);
    for (const relPatch of collectPatchFiles(realPatchesDir, realPatchesDir)) {
      if (!referencedPatches.has(relPatch)) {
        errors.push(`Unreferenced patch file in patches/: ${relPatch}`);
      }
    }
  }

  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const errors = validateRepo();
  if (errors.length > 0) {
    for (const error of errors) {
      console.error(`Error: ${error}`);
    }
    process.exit(1);
  }
  console.log('Validation passed.');
}
