# @pnpm/security-patches

Community-maintained security patches for vulnerable npm package versions, distributed as a static [pnpm config dependency](https://pnpm.io/config-dependencies) without `pnpmfile` hooks.

## Usage

Add `@pnpm/security-patches` to `configDependencies` and include `patchedDependencies` in your `pnpm-workspace.yaml`:

```yaml
configDependencies:
  "@pnpm/security-patches": 0.1.0+<sha512-integrity>

include:
  "@pnpm/security-patches":
    - patchedDependencies
```

Or run:

```sh
pnpm add --config @pnpm/security-patches
```

and add the `include` block to `pnpm-workspace.yaml`.

### How it works

- `config.yaml` sets `patchedDependencies.unused: ignore`, so pnpm only applies patches for packages present in your lockfile and does not fail on unused patches from this repository (while preserving your workspace's own `patchedDependencies.unused` policy).
- Each patch entry declares `fixes: [GHSA-xxxx-xxxx-xxxx]`. When `pnpm-lock.yaml` records the patch for all vulnerable resolutions of a package, `pnpm audit` automatically suppresses those advisories.
- No JavaScript hooks (`pnpmfile.mjs`) are executed.

## Repository Structure

```text
├── patches/
│   ├── config.yaml             # Static pnpm config (patchedDependencies.unused + rules)
│   └── <pkg>/                  # Unified diff patch files grouped per package name
├── scripts/
│   ├── validate.mjs            # Validates package.json, patches/config.yaml, and patch files
│   ├── verify-patches.mjs      # Verifies changed patches apply cleanly to npm tarballs
│   └── find-advisories.mjs     # Discovers recent npm advisories filtered by popularity
└── test/                       # Automated validation and advisory-tracker tests
```

## Contributing a Patch

1. Create a minimal unified diff in `patches/<pkg>/` (for example, `patches/example/1.0.0-1.2.2.patch`, or `patches/@scope/pkg/1.0.0.patch`).
2. Register it in `patches/config.yaml` under `patchedDependencies.rules`:
   ```yaml
   patchedDependencies:
     unused: ignore
     rules:
       "example@<1.2.3":
         path: ./example/1.0.0-1.2.2.patch
         fixes:
           - GHSA-xxxx-xxxx-xxxx
   ```
3. Run validation and tests:
   ```sh
   pnpm run validate
   pnpm test
   ```

A rule's `fixes` makes `pnpm audit` stop reporting the advisory, so the patch must cover every copy of the vulnerable code in the package, including prebuilt bundles. If a bundle cannot be patched practically (for example minified code), delete it in the patch instead. pnpm removes a file listed as a deletion without its content:

```diff
diff --git a/dist/bundle.min.js b/dist/bundle.min.js
deleted file mode 100644
```

## Tracking New Advisories

Run the advisory discovery script to list recent reviewed npm advisories from the GitHub Advisory Database that are not yet covered in `config.yaml` and meet a weekly download threshold:

```sh
pnpm run find-advisories -- --min-weekly-downloads 100000 --limit 25
```
