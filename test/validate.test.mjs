import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { validateRepo } from '../scripts/validate.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeTempRepo (files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-sec-patches-'))
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath)
    fs.mkdirSync(path.dirname(fullPath), { recursive: true })
    fs.writeFileSync(fullPath, content)
  }
  return dir
}

const VALID_PKG = JSON.stringify({
  name: '@pnpm/security-patches',
  version: '0.1.0',
  pnpm: { config: './patches/config.yaml' },
  files: ['patches'],
})

const SAMPLE_DIFF = [
  '--- a/index.js',
  '+++ b/index.js',
  '@@ -1 +1 @@',
  '-old();',
  '+safe();',
  '',
].join('\n')

test('repository config and patches pass validation', () => {
  assert.deepEqual(validateRepo(REPO_ROOT), [])
})

test('accepts valid per-package config.yaml entries with GHSA fixes', () => {
  const dir = makeTempRepo({
    'package.json': VALID_PKG,
    'patches/foo/config.yaml': [
      'rules:',
      '  "foo@1.0.0":',
      '    path: ./1.0.0.patch',
      '    fixes:',
      '      - GHSA-abcd-efgh-ijkl',
      '',
    ].join('\n'),
    'patches/foo/1.0.0.patch': SAMPLE_DIFF,
    'patches/@scope/bar/config.yaml': [
      'rules:',
      '  "@scope/bar@2.0.0":',
      '    path: ./2.0.0.patch',
      '    fixes:',
      '      - GHSA-1111-2222-3333',
      '',
    ].join('\n'),
    'patches/@scope/bar/2.0.0.patch': SAMPLE_DIFF,
  })

  assert.deepEqual(validateRepo(dir), [])
})

test('rejects patch paths outside patches/pkg/, invalid GHSA IDs, and wrong package target', () => {
  const dir = makeTempRepo({
    'package.json': VALID_PKG,
    'patches/foo/config.yaml': [
      'extra: true',
      'rules:',
      '  "foo@1.0.0":',
      '    path: ../../outside.patch',
      '    fixes:',
      '      - CVE-2026-0001',
      '  "bar@1.0.0":',
      '    path: ./1.0.0.patch',
      '    fixes:',
      '      - GHSA-1111-2222-3333',
      '',
    ].join('\n'),
    'outside.patch': SAMPLE_DIFF,
    'patches/foo/1.0.0.patch': SAMPLE_DIFF,
    'patches/orphan.patch': SAMPLE_DIFF,
  })

  const errors = validateRepo(dir)
  assert.ok(errors.some((err) => err.includes('unsupported field "extra"')))
  assert.ok(errors.some((err) => err.includes('must live in patches/foo/')))
  assert.ok(errors.some((err) => err.includes('must target "foo"')))
  assert.ok(errors.some((err) => err.includes('invalid GHSA ID')))
  assert.ok(errors.some((err) => err.includes('Unreferenced patch file')))
})

test('rejects overlapping semver ranges for the same package', () => {
  const dir = makeTempRepo({
    'package.json': VALID_PKG,
    'patches/protobufjs/config.yaml': [
      'rules:',
      '  "protobufjs@>=8.4.1 <=8.7.2":',
      '    path: ./a.patch',
      '    fixes:',
      '      - GHSA-vr58-973w-rrxh',
      '  "protobufjs@>=8.6.5 <=8.6.6":',
      '    path: ./b.patch',
      '    fixes:',
      '      - GHSA-85hq-9rm8-3w8q',
      '',
    ].join('\n'),
    'patches/protobufjs/a.patch': SAMPLE_DIFF,
    'patches/protobufjs/b.patch': SAMPLE_DIFF,
  })

  const errors = validateRepo(dir)
  assert.ok(
    errors.some((err) => err.includes('Overlapping semver ranges for "protobufjs"')),
    `Expected overlap error, got: ${errors.join('; ')}`
  )
})

test('rejects empty or falsy per-package config.yaml values', () => {
  for (const content of ['', 'null\n', 'false\n', '0\n']) {
    const dir = makeTempRepo({
      'package.json': VALID_PKG,
      'patches/foo/config.yaml': content,
    })
    const errors = validateRepo(dir)
    assert.ok(
      errors.some((err) => err.includes('must define a "rules" mapping')),
      `Expected rules mapping error for ${JSON.stringify(content)}, got: ${errors.join('; ')}`
    )
  }
})
