import eslintConfig from '@pnpm/eslint-config'
import * as regexpPlugin from 'eslint-plugin-regexp'

const JS_FILES = ['**/*.js', '**/*.mjs']
const TEST_FILES = ['**/*.test.mjs']

function retarget (config) {
  if (!config.files) return config
  const isTestConfig = config.files.some((pattern) => pattern.includes('test'))
  return { ...config, files: isTestConfig ? TEST_FILES : JS_FILES }
}

export default [
  {
    ignores: ['**/node_modules', 'patches/**'],
  },
  ...eslintConfig.map(retarget),
  regexpPlugin.configs['flat/recommended'],
  {
    files: JS_FILES,
    rules: {
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      'import-x/no-extraneous-dependencies': 'off',
    },
  },
  {
    files: TEST_FILES,
    rules: {
      '@typescript-eslint/no-floating-promises': ['error', {
        allowForKnownSafeCalls: [
          { from: 'package', package: 'node:test', name: ['describe', 'it', 'suite', 'test'] },
        ],
      }],
    },
  },
  {
    files: ['eslint.config.mjs'],
    rules: {
      'import-x/no-default-export': 'off',
    },
  },
]
