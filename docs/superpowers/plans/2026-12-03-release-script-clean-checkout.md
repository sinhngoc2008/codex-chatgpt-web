# Windows Release Script Clean-Checkout Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal:** Make the Windows x64 release script work from a clean checkout and ensure a checksum-verified cached Electron archive is the archive electron-builder consumes.

**Architecture:** release.ps1 will install the pinned root and launcher dependencies before reading Electron's installed checksum manifest. It will verify a matching cached archive and expose its path through CODEX_WEB_GPT_ELECTRON_DIST. package.cjs will forward that value to electron-builder as electronDist.

**Tech Stack:** PowerShell, Bun 1.4.0, Node.js, electron-builder 26.15.3, Node.js built-in test runner.

**Spec:** docs/superpowers/specs/2026-12-03-release-script-clean-checkout-design.md

## Global Constraints

- Keep the change limited to scripts/release.ps1 and launcher/scripts/package.cjs.
- Keep the pinned Bun version at 1.4.0 and Electron version at 42.11.16.
- Run root and launcher bun install --frozen-lockfile unless -SkipInstall is supplied.
- Verify a matching cached Electron archive against launcher/node_modules/electron/checksums.json with SHA-256 before using it.
- Keep electron-builder's default Electron distribution behavior when no matching cached archive exists.
- Preserve -SkipInstall, -RunTests, artifact naming, the SHA-256 sidecar, and process environment restoration.
- Do not change manifests, lockfiles, dependency versions, CI workflows, publishing, or macOS/Linux packaging.
- Preserve all pre-existing working-tree changes and do not install the generated application.

## Review Focus

- A clean dependency tree with a cached archive must install both dependency trees before reading the checksum manifest. Cover with the clean-checkout fixture in Task 1.
- -SkipInstall must skip both installs while still validating a cached archive against the installed manifest. Cover with the skip-install fixture in Task 1.
- A missing checksum manifest, missing archive entry, or mismatched digest must stop before packaging. Cover invalid-manifest cases in Task 1.
- No matching cached archive must leave electron-builder's normal distribution resolution active, including when the parent process had a stale CODEX_WEB_GPT_ELECTRON_DIST. Cover the no-cache fixture in Task 1 and the unset-environment case in Task 2.
- An archive path containing spaces must reach electron-builder unchanged as one argument. Cover in Task 2.

---

### Task 1: Run dependency installation before cached Electron verification

**Files:**
- Modify: scripts/release.ps1

**Interfaces:**
- Consumes: $BunPath, $NodePath, $SkipInstall, $launcherManifest, and the existing Invoke-Checked helper.
- Produces: CODEX_WEB_GPT_ELECTRON_DIST set only to a checksum-verified archive path during the release operation.

- [ ] **Step 1: Create a temporary PowerShell integration fixture**

Create the fixture under $env:TEMP, outside the repository. Copy the release script and provide minimal root and launcher manifests with matching version 6.2.1, Bun 1.4.0, and Electron 42.11.16. Add a fake cached Electron ZIP. Use a mock Bun executable that reports 1.4.0, records each command, creates launcher/node_modules/electron/checksums.json only when the launcher frozen install runs, and writes the expected installer when the package command runs. The root manifest must include packageManager bun@1.4.0. The launcher manifest must include devDependencies.electron 42.11.16. Use the installed Node executable for -NodePath.

The fixture must assert that a clean-checkout run completes, root install precedes launcher install, checksum verification happens after launcher install, and the package command receives the verified archive path.

- [ ] **Step 2: Run the fixture against the current script**

Run: pwsh -NoProfile -File <fixture>\Test-ReleaseScriptCleanCheckout.ps1

Expected: FAIL because the current script looks for checksums.json before the mock launcher install creates it.

- [ ] **Step 3: Move cache lookup and checksum verification after installation**

Move the Electron cache search and checksum-manifest validation into the existing try block, immediately after the optional root and launcher frozen installs. Keep the root install before the launcher install. Preserve the existing archive filename and SHA-256 calculation. Read the checksum property first and throw a clear missing-entry error when the archive key or its value is absent. Keep a specific mismatch error when the digest differs.

Clear CODEX_WEB_GPT_ELECTRON_DIST inside the try block before optional cache selection. Set it only after successful checksum verification. The existing finally block must restore the caller's original value.

- [ ] **Step 4: Extend and run the fixture's failure cases**

Assert that -SkipInstall performs no install commands and still verifies an available cached archive. Assert that a missing manifest, missing checksum entry, or mismatched digest stops before typecheck/build/package commands. Assert that no matching archive leaves CODEX_WEB_GPT_ELECTRON_DIST unset during packaging, even when the parent process supplied a stale value. Verify that the original process environment value is restored after both successful and failing runs. Confirm the expected installer name and SHA-256 sidecar remain unchanged.

Run: pwsh -NoProfile -File <fixture>\Test-ReleaseScriptCleanCheckout.ps1

Expected: all clean-checkout, skip-install, invalid-checksum, and no-cache cases PASS.

- [ ] **Step 5: Validate PowerShell syntax**

Run the following from the repository root:

    $tokens = $null
    $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile(
        (Resolve-Path 'scripts/release.ps1'),
        [ref]$tokens,
        [ref]$errors
    ) | Out-Null
    if ($errors.Count) { $errors | Format-List; exit 1 }

Expected: no parser errors.

### Task 2: Forward the verified Electron archive to electron-builder

**Files:**
- Modify: launcher/scripts/package.cjs

**Interfaces:**
- Consumes: process.env.CODEX_WEB_GPT_ELECTRON_DIST, copied into the existing env object.
- Produces: one --config.electronDist=<path> argument when the environment value is set, and no override when it is unset.

- [ ] **Step 1: Create a temporary Node.js VM harness**

Create a harness outside the repository that evaluates package.cjs with stubbed filesystem and child-process operations. Capture the spawnSync arguments and simulate one generated installer so the script completes normally.

Add assertions for a set archive path containing spaces and for an unset environment variable.

- [ ] **Step 2: Run the harness against the current packager**

Run: node <temp>\Test-PackageElectronDistForwarding.cjs

Expected: FAIL because the current builderArgs omit CODEX_WEB_GPT_ELECTRON_DIST.

- [ ] **Step 3: Append the electronDist override when configured**

After constructing the existing base builderArgs, append exactly one --config.electronDist=<path> argument when the environment value is non-empty. Keep it as one array element so paths containing spaces remain intact with spawnSync and shell: false. Leave the argument absent when the variable is unset.

- [ ] **Step 4: Run the harness and launcher tests**

Run the harness, then run bun run test with launcher as the working directory.

Expected: both harness cases PASS and the launcher test suite passes.

- [ ] **Step 5: Validate the electron-builder CLI configuration**

Use the installed electron-builder argument parser and configuration validator with --config.electronDist=<absolute ZIP path containing spaces>.

Expected: the parser retains the exact path and the configuration validator accepts electronDist.

---

## Final Verification

- Re-run the PowerShell parser check and both temporary integration harnesses.
- Run node --check launcher/scripts/package.cjs.
- Run bun run test from launcher.
- Inspect the complete untracked scripts/release.ps1 and git diff for launcher/scripts/package.cjs. Confirm no manifests, lockfiles, CI files, or unrelated files changed.
- Do not run a full release or publish artifacts as part of this focused fix. Report full Windows release execution separately if requested.
