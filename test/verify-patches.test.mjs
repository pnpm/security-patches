import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePatchKey } from '../scripts/validate.mjs';
import {
  selectMatchingVersions,
  selectTargetRules,
} from '../scripts/verify-patches.mjs';

test('selectMatchingVersions filters exact and range specifiers', () => {
  const versions = ['8.0.0', '8.0.1', '8.1.0-alpha.1', '8.4.2', '8.8.0'];
  assert.deepEqual(
    selectMatchingVersions(versions, parsePatchKey('protobufjs@>=8.0.0 <=8.4.2')),
    ['8.0.0', '8.0.1', '8.4.2'],
  );
  assert.deepEqual(
    selectMatchingVersions(versions, parsePatchKey('protobufjs@8.0.1')),
    ['8.0.1'],
  );
});

test('selectTargetRules picks added/modified rules and modified patch files', () => {
  const baseConfig = {
    patchedDependencies: {
      rules: {
        'a@1.0.0': { path: './patches/a@1.0.0.patch', fixes: ['GHSA-1111-2222-3333'] },
        'b@1.0.0': { path: './patches/b@1.0.0.patch', fixes: ['GHSA-4444-5555-6666'] },
      },
    },
  };
  const currentConfig = {
    patchedDependencies: {
      rules: {
        'a@1.0.0': { path: './patches/a@1.0.0.patch', fixes: ['GHSA-1111-2222-3333'] },
        'b@1.0.0': { path: './patches/b@1.0.0.patch', fixes: ['GHSA-4444-5555-6666'] },
        'c@2.0.0': { path: './patches/c@2.0.0.patch', fixes: ['GHSA-7777-8888-9999'] },
      },
    },
  };

  const selected = selectTargetRules(currentConfig, baseConfig, {
    changedFiles: new Set(['patches/b@1.0.0.patch']),
  });
  assert.deepEqual(
    selected.map(([key]) => key),
    ['b@1.0.0', 'c@2.0.0'],
  );
});
