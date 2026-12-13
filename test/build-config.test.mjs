import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import YAML from 'yaml'

import { buildConfig } from '../scripts/build-config.mjs'

test('buildConfig merges unscoped and scoped package configs into patches/config.yaml', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-build-config-'))
  fs.mkdirSync(path.join(dir, 'patches', 'tar'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'patches', '@scope', 'pkg'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'patches', 'tar', 'config.yaml'),
    [
      'rules:',
      '  "tar@6.2.1":',
      '    path: ./6.2.1.patch',
      '    fixes:',
      '      - GHSA-5qxq-cgm8-6j7r',
      '',
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(dir, 'patches', '@scope', 'pkg', 'config.yaml'),
    [
      'rules:',
      '  "@scope/pkg@1.0.0":',
      '    path: ./1.0.0.patch',
      '    fixes:',
      '      - GHSA-abcd-efgh-ijkl',
      '',
    ].join('\n')
  )

  const outPath = buildConfig(dir)
  const generated = YAML.parse(fs.readFileSync(outPath, 'utf8'))
  assert.deepEqual(generated, {
    patchedDependencies: {
      unused: 'ignore',
      rules: {
        '@scope/pkg@1.0.0': {
          path: './@scope/pkg/1.0.0.patch',
          fixes: ['GHSA-abcd-efgh-ijkl'],
        },
        'tar@6.2.1': {
          path: './tar/6.2.1.patch',
          fixes: ['GHSA-5qxq-cgm8-6j7r'],
        },
      },
    },
  })
})
