import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parsePatchKey } from '../scripts/validate.mjs';
import {
  collectExactVersionsByPkg,
  selectMatchingVersions,
  selectTargetRules,
  splitContentlessDeletions,
} from '../scripts/verify-patches.mjs';

test('selectMatchingVersions filters exact, v-prefixed, and range specifiers excluding exact overrides', () => {
  const versions = ['8.0.0', '8.0.1', '8.1.0-alpha.1', '8.4.2', '8.8.0'];
  assert.deepEqual(
    selectMatchingVersions(versions, parsePatchKey('protobufjs@>=8.0.0 <=8.4.2'), {
      excludedExactVersions: new Set(['8.0.1']),
    }),
    ['8.0.0', '8.4.2'],
  );
  assert.deepEqual(
    selectMatchingVersions(versions, parsePatchKey('protobufjs@v8.0.1')),
    ['8.0.1'],
  );
  const exactMap = collectExactVersionsByPkg({
    patchedDependencies: { rules: { 'protobufjs@v8.0.1': {} } },
  });
  assert.deepEqual([...exactMap.get('protobufjs')], ['8.0.1']);
});

test('selectTargetRules picks added/modified rules and non-canonical modified patch paths', () => {
  const baseConfig = {
    patchedDependencies: {
      rules: {
        'a@1.0.0': { path: './a/1.0.0.patch', fixes: ['GHSA-1111-2222-3333'] },
        'b@1.0.0': { path: './b/../b/1.0.0.patch', fixes: ['GHSA-4444-5555-6666'] },
      },
    },
  };
  const currentConfig = {
    patchedDependencies: {
      rules: {
        'a@1.0.0': { path: './a/1.0.0.patch', fixes: ['GHSA-1111-2222-3333'] },
        'b@1.0.0': { path: './b/../b/1.0.0.patch', fixes: ['GHSA-4444-5555-6666'] },
        'c@2.0.0': { path: './c/2.0.0.patch', fixes: ['GHSA-7777-8888-9999'] },
      },
    },
  };

  const selected = selectTargetRules(currentConfig, baseConfig, {
    changedFiles: new Set(['patches/b/1.0.0.patch']),
  });
  assert.deepEqual(
    selected.map(([key]) => key),
    ['b@1.0.0', 'c@2.0.0'],
  );
});

test('selectTargetRules selects unchanged range rule when an exact override is removed', () => {
  const baseConfig = {
    patchedDependencies: {
      rules: {
        'a@>=1.0.0 <2.0.0': { path: './a/range.patch', fixes: ['GHSA-1111-2222-3333'] },
        'a@1.0.1': { path: './a/1.0.1.patch', fixes: ['GHSA-1111-2222-3333'] },
        'a@>=2.0.0 <3.0.0': { path: './a/v2.patch', fixes: ['GHSA-4444-5555-6666'] },
      },
    },
  };
  const currentConfig = {
    patchedDependencies: {
      rules: {
        'a@>=1.0.0 <2.0.0': { path: './a/range.patch', fixes: ['GHSA-1111-2222-3333'] },
        'a@>=2.0.0 <3.0.0': { path: './a/v2.patch', fixes: ['GHSA-4444-5555-6666'] },
      },
    },
  };

  const selected = selectTargetRules(currentConfig, baseConfig);
  assert.deepEqual(
    selected.map(([key]) => key),
    ['a@>=1.0.0 <2.0.0'],
  );
});

test('selectTargetRules detects edits to symlink target and intermediate symlink paths', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-verify-symlink-'));
  try {
    const pkgDir = path.join(tmpDir, 'patches', 'foo');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'actual.patch'), 'diff');
    fs.symlinkSync('actual.patch', path.join(pkgDir, 'middle.patch'));
    fs.symlinkSync('middle.patch', path.join(pkgDir, 'link.patch'));

    const config = {
      patchedDependencies: {
        rules: {
          'foo@1.0.0': { path: './foo/link.patch', fixes: ['GHSA-1111-2222-3333'] },
        },
      },
    };
    for (const changed of ['patches/foo/actual.patch', 'patches/foo/middle.patch']) {
      const selected = selectTargetRules(config, config, {
        changedFiles: new Set([changed]),
        rootDir: tmpDir,
      });
      assert.deepEqual(
        selected.map(([key]) => key),
        ['foo@1.0.0'],
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('splitContentlessDeletions separates content-less deletions and keeps the rest byte-exact', () => {
  const edit = [
    'diff --git a/src/a.js b/src/a.js',
    'index 1111111..2222222 100644',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1 +1 @@',
    '-old();\r',
    '+safe();\r',
    '',
  ].join('\n');
  const deletionWithContent = [
    'diff --git a/old.js b/old.js',
    'deleted file mode 100644',
    '--- a/old.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-gone();',
    '',
  ].join('\n');
  const contentless = [
    'diff --git a/dist/with space.min.js b/dist/with space.min.js',
    'deleted file mode 100644',
    'diff --git a/dist/b.js b/dist/b.js',
    'deleted file mode 100644',
    'index 1111111..0000000',
    '',
  ].join('\n');

  assert.deepEqual(splitContentlessDeletions(edit + contentless + deletionWithContent), {
    deletedPaths: ['dist/with space.min.js', 'dist/b.js'],
    rest: edit + deletionWithContent,
  });
  assert.deepEqual(splitContentlessDeletions(contentless), {
    deletedPaths: ['dist/with space.min.js', 'dist/b.js'],
    rest: '',
  });
  assert.deepEqual(splitContentlessDeletions(edit), { deletedPaths: [], rest: edit });
});
