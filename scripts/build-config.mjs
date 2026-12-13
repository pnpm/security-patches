import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import YAML from 'yaml'

function listScopedPackageDirs (patchesDir, scopeName) {
  const scopeDir = path.join(patchesDir, scopeName)
  return fs.readdirSync(scopeDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({
      pkgName: `${scopeName}/${entry.name}`,
      pkgDir: path.join(scopeDir, entry.name),
    }))
}

export function listPackageDirs (patchesDir) {
  if (!fs.existsSync(patchesDir)) {
    return []
  }
  const result = []
  for (const entry of fs.readdirSync(patchesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    if (entry.name.startsWith('@')) {
      result.push(...listScopedPackageDirs(patchesDir, entry.name))
    } else {
      result.push({
        pkgName: entry.name,
        pkgDir: path.join(patchesDir, entry.name),
      })
    }
  }
  return result.sort((left, right) => left.pkgName.localeCompare(right.pkgName))
}

export function rewritePatchPath (pkgName, rulePath) {
  const normalized = path.posix.normalize(`${pkgName}/${rulePath.replaceAll('\\', '/')}`)
  return `./${normalized}`
}

export function mergePackageConfigs (entries) {
  const rules = {}
  for (const { pkgName, config } of entries) {
    const pkgRules = config?.rules
    if (!pkgRules || typeof pkgRules !== 'object' || Array.isArray(pkgRules)) {
      continue
    }
    for (const [patchKey, rule] of Object.entries(pkgRules)) {
      rules[patchKey] = {
        ...rule,
        ...(typeof rule?.path === 'string' ? { path: rewritePatchPath(pkgName, rule.path) } : {}),
      }
    }
  }
  return {
    patchedDependencies: {
      unused: 'ignore',
      rules,
    },
  }
}

export function loadMergedConfig (rootDir = process.cwd()) {
  const patchesDir = path.join(rootDir, 'patches')
  const entries = []
  for (const { pkgName, pkgDir } of listPackageDirs(patchesDir)) {
    const configPath = path.join(pkgDir, 'config.yaml')
    if (!fs.existsSync(configPath)) {
      continue
    }
    entries.push({
      pkgName,
      config: YAML.parse(fs.readFileSync(configPath, 'utf8')),
    })
  }
  return mergePackageConfigs(entries)
}

export function buildConfig (rootDir = process.cwd()) {
  const config = loadMergedConfig(rootDir)
  const outPath = path.join(rootDir, 'patches', 'config.yaml')
  fs.writeFileSync(outPath, YAML.stringify(config), 'utf8')
  return outPath
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const outPath = buildConfig()
  console.log(`Generated ${path.relative(process.cwd(), outPath)}`)
}
