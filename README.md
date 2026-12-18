# @pnpm/security-patches

Security patches for vulnerable npm package versions, distributed as a static [pnpm config dependency](https://pnpm.io/config-dependencies) without `pnpmfile` hooks.

The patches are written and maintained by the pnpm maintainers using automated agents. Pull requests from outside contributors are not accepted; to request a patch for an advisory, open an issue.

## Usage

Add `@pnpm/security-patches` to `configDependencies` and include `patchedDependencies` in your `pnpm-workspace.yaml`:

```yaml
configDependencies:
  "@pnpm/security-patches": ^0.1.0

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
│   ├── <pkg>/
│   │   ├── config.yaml         # Per-package patch rules (excluded from npm tarball)
│   │   └── *.patch             # Unified diff patch files
│   └── config.yaml             # Generated on prepack (gitignored)
├── scripts/
│   ├── build-config.mjs        # Merges patches/*/config.yaml into patches/config.yaml
│   ├── validate.mjs            # Validates package.json, per-package configs, and patches
│   ├── verify-patches.mjs      # Verifies changed patches apply cleanly to npm tarballs
│   └── find-advisories.mjs     # Discovers recent npm advisories filtered by popularity
└── test/                       # Automated validation and advisory-tracker tests
```

## Adding a Patch

These are the steps the maintainers' agents follow when adding a patch.

1. Create a minimal unified diff in `patches/<pkg>/` (for example, `patches/example/1.0.0-1.2.2.patch`, or `patches/@scope/pkg/1.0.0.patch`).
2. Register it in `patches/<pkg>/config.yaml` under `rules` (with `path` relative to that package directory):
   ```yaml
   rules:
     "example@<1.2.3":
       path: ./1.0.0-1.2.2.patch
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
