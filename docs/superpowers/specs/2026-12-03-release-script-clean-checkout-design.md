# Windows Release Script Clean-Checkout Design

## Intent

Make the Windows x64 release script work from a clean checkout when the pinned Bun runtime is available. The current script looks for `launcher/node_modules/electron/checksums.json` before it installs launcher dependencies, so a clean checkout fails before reaching the install step. The script also prepares `CODEX_WEB_GPT_ELECTRON_DIST`, but `launcher/scripts/package.cjs` currently does not forward that verified archive to electron-builder.

## Goals

- Install root and launcher dependencies with their existing frozen Bun lockfiles before reading the installed Electron checksum manifest.
- Verify a matching cached Electron archive against the checksum published by the installed Electron package.
- Pass a successfully verified archive to electron-builder through its `electronDist` configuration.
- Preserve the release artifact name, SHA-256 sidecar, native Windows packaging, and existing environment restoration behavior.

## Non-goals

- Installing or updating Bun or Node.js.
- Changing dependency versions, package manifests, or lockfiles.
- Changing CI workflows or release publishing behavior.
- Installing the generated application or changing an existing installation or user profile.
- Changing macOS or Linux packaging.

## Anti-goals

- Skipping or weakening Electron archive checksum verification.
- Automatically updating the pinned toolchain or dependencies.
- Deleting or clearing shared Electron caches.

## Constraints

- The root project pins Bun `1.4.0` and the launcher depends on Electron `42.11.16`.
- The release script targets Windows x64 and uses the existing root and launcher frozen lockfiles.
- `-SkipInstall` continues to mean that the caller supplies an already-installed dependency tree. If a cached Electron archive is selected, its checksum manifest must still be present and valid.
- If no matching cached Electron archive exists, electron-builder retains its normal download and cache behavior.
- Existing user changes in the working tree must be preserved.

## Approaches considered

1. **Install first, then verify and pass the cached archive (selected).** Run both frozen installs before looking up the installed Electron checksum manifest. Verify a matching cached archive and pass its path from `release.ps1` through `package.cjs` to electron-builder. This fixes clean-checkout ordering and ensures the archive that was verified is the archive electron-builder uses.
2. **Move only the checksum check.** Run the checksum check after dependency installation but leave `package.cjs` unchanged. This fixes the immediate missing-manifest failure, but the prepared `CODEX_WEB_GPT_ELECTRON_DIST` value remains unused and electron-builder independently chooses its Electron distribution.
3. **Require preinstalled dependencies.** Keep the current check and document a manual install prerequisite. This preserves the current script structure but leaves a clean checkout unable to release without a separate setup step.

The user selected the first approach because it fixes the clean-checkout failure and keeps checksum verification connected to the archive used for packaging.

## Design

`scripts/release.ps1` will continue to resolve and validate Bun and Node.js first. It will then prepare the release environment and run the root and launcher `bun install --frozen-lockfile` commands unless `-SkipInstall` was supplied. After the installs, it will search the existing Electron cache for the archive matching the launcher manifest's Electron version. If found, it will load `launcher/node_modules/electron/checksums.json`, require the archive entry, calculate the archive's SHA-256, and stop with a specific error if the manifest entry is missing or the digest differs. Only after successful verification will it set `CODEX_WEB_GPT_ELECTRON_DIST`.

`launcher/scripts/package.cjs` will append `--config.electronDist=<archive path>` to the electron-builder arguments when `CODEX_WEB_GPT_ELECTRON_DIST` is set. When it is unset, packaging will use electron-builder's existing distribution resolution. The existing `finally` block in the PowerShell script will continue restoring process environment variables.

## Acceptance criteria

- A clean dependency state no longer fails on the checksum manifest before the two frozen installs run.
- A matching cached archive is accepted only when its SHA-256 matches the installed Electron checksum manifest.
- A missing checksum entry or mismatched digest stops packaging with a clear error.
- When a verified archive path is supplied, `package.cjs` passes that exact path to electron-builder as `electronDist`.
- When no cached archive is found, `package.cjs` does not add an `electronDist` override.
- Existing `-SkipInstall`, `-RunTests`, artifact naming, checksum sidecar, and environment restoration behavior remain intact.
- Validation covers PowerShell parsing and the package-argument selection behavior. A full Windows release is reported separately if it is run.

## Implementation choices left to the builder

- Keep the change limited to `scripts/release.ps1` and `launcher/scripts/package.cjs`.
- Reuse the existing `Invoke-Checked` helper and existing cache lookup convention.
- Add only focused regression coverage if the argument-selection behavior cannot be verified reliably without it.
