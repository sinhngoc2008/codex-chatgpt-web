# Build a Windows x64 NSIS release without modifying an installed application.
[CmdletBinding()]
param(
    [string]$BunPath,
    [string]$NodePath,
    [switch]$SkipInstall,
    [switch]$RunTests
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repository = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$launcher = Join-Path $repository 'launcher'
$rootManifest = Get-Content -LiteralPath (Join-Path $repository 'package.json') -Raw | ConvertFrom-Json
$launcherManifest = Get-Content -LiteralPath (Join-Path $launcher 'package.json') -Raw | ConvertFrom-Json

if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem) {
    throw 'Windows x64 is required to create the NSIS installer.'
}
if ($rootManifest.version -ne $launcherManifest.version) {
    throw 'Root and launcher package versions must match.'
}

if (-not $BunPath) {
    $command = Get-Command bun -ErrorAction SilentlyContinue
    if ($command) { $BunPath = $command.Source }
}
if (-not $BunPath) {
    $bundledBunRelativePath = 'Codex Web GPT\resources\runtime\runtime\bun.exe'
    $bunCandidates = @(
        (Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') $bundledBunRelativePath),
        (Join-Path $env:ProgramFiles $bundledBunRelativePath)
    )
    foreach ($candidate in $bunCandidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $BunPath = $candidate
            break
        }
    }
}
if (-not $BunPath -or -not (Test-Path -LiteralPath $BunPath -PathType Leaf)) {
    throw 'Bun was not found. Supply -BunPath with a Bun executable.'
}
$BunPath = (Resolve-Path -LiteralPath $BunPath).ProviderPath
$requiredBunVersion = ([string]$rootManifest.packageManager -replace '^bun@', '')
$actualBunVersion = ([string](& $BunPath --version)).Trim()
if ($LASTEXITCODE -ne 0 -or $actualBunVersion -ne $requiredBunVersion) {
    throw "Expected Bun $requiredBunVersion, received $actualBunVersion."
}
if (-not $NodePath) {
    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCommand) { $NodePath = $nodeCommand.Source }
}
if (-not $NodePath) {
    $nodeCandidates = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
        (Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe')
    )
    foreach ($candidate in $nodeCandidates) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $NodePath = $candidate
            break
        }
    }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath -PathType Leaf)) {
    throw 'Node.js is required for electron-builder. Install Node.js or pass -NodePath with the full path to node.exe.'
}
$NodePath = (Resolve-Path -LiteralPath $NodePath).ProviderPath
$nodeVersion = [string](& $NodePath --version)
if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch '^v\d+\.\d+\.\d+$') {
    throw "Node.js could not be executed: $NodePath"
}

function Invoke-Checked {
    param([string]$WorkingDirectory, [string]$Executable, [string[]]$Arguments)
    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $Executable @Arguments
        if ($LASTEXITCODE -ne 0) {
            throw "Command failed with exit code $LASTEXITCODE in $WorkingDirectory."
        }
    } finally {
        Pop-Location
    }
}

$environmentNames = @('TEMP', 'TMP', 'TMPDIR', 'ELECTRON_BUILDER_CACHE', 'CODEX_WEB_GPT_BUN', 'CODEX_WEB_GPT_ELECTRON_DIST', 'PATH')
$oldEnvironment = @{}
foreach ($name in $environmentNames) {
    $oldEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
}
$tempRoot = Join-Path $launcher 'build\release-temp'
$cacheRoot = Join-Path $launcher 'build\pack-cache'
New-Item -ItemType Directory -Path $tempRoot, $cacheRoot -Force | Out-Null

try {
    $env:CODEX_WEB_GPT_ELECTRON_DIST = $null
    $env:TEMP = $tempRoot
    $env:TMP = $tempRoot
    $env:TMPDIR = $tempRoot
    $env:ELECTRON_BUILDER_CACHE = $cacheRoot
    $env:CODEX_WEB_GPT_BUN = $BunPath
    $env:PATH = "$(Split-Path -Parent $NodePath);$env:PATH"
    Write-Output "Using Node.js $nodeVersion from $NodePath"
    if (-not $SkipInstall) {
        Invoke-Checked $repository $BunPath @('install', '--frozen-lockfile')
        Invoke-Checked $launcher $BunPath @('install', '--frozen-lockfile')
    }

    $electronVersion = [string]$launcherManifest.devDependencies.electron
    $electronArchiveName = "electron-v$electronVersion-win32-x64.zip"
    $electronCache = Join-Path $env:LOCALAPPDATA 'electron\Cache'
    $electronArchive = $null
    if (Test-Path -LiteralPath $electronCache -PathType Container) {
        $electronArchive = Get-ChildItem -LiteralPath $electronCache -Filter $electronArchiveName -File -Recurse |
            Select-Object -First 1
    }
    if ($electronArchive) {
        $checksumsPath = Join-Path $launcher 'node_modules\electron\checksums.json'
        if (-not (Test-Path -LiteralPath $checksumsPath -PathType Leaf)) {
            throw "Electron checksum manifest was not found: $checksumsPath"
        }
        $checksums = Get-Content -LiteralPath $checksumsPath -Raw | ConvertFrom-Json
        $checksumEntry = $checksums.PSObject.Properties[$electronArchiveName]
        if (-not $checksumEntry -or [string]::IsNullOrWhiteSpace([string]$checksumEntry.Value)) {
            throw "Electron checksum manifest does not contain a SHA-256 entry for $electronArchiveName."
        }
        $expectedHash = [string]$checksumEntry.Value
        $actualHash = (Get-FileHash -LiteralPath $electronArchive.FullName -Algorithm SHA256).Hash
        if ($actualHash -ine $expectedHash) {
            throw "Cached Electron archive has an invalid checksum: $($electronArchive.FullName)"
        }

        $env:CODEX_WEB_GPT_ELECTRON_DIST = $electronArchive.FullName
        Write-Output "Using verified cached Electron $electronVersion archive."
    }

    Invoke-Checked $repository $BunPath @('run', 'typecheck')
    Invoke-Checked $launcher $BunPath @('run', 'typecheck')
    if ($RunTests) {
        Invoke-Checked $repository $BunPath @('test', './tests')
        Invoke-Checked $launcher $BunPath @('run', 'test')
    }

    # The runner config loader avoids Windows restrictions on Vite's temporary esbuild files.
    Invoke-Checked $launcher $BunPath @('./node_modules/vite/bin/vite.js', 'build', '--configLoader', 'runner')
    Invoke-Checked $launcher $BunPath @('run', 'build:runtime')
    Invoke-Checked $launcher $BunPath @('run', 'scripts/package.cjs', '--win')

    $artifact = Join-Path $launcher "artifacts\codex-web-gpt-$($rootManifest.version)-win-x64.exe"
    if (-not (Test-Path -LiteralPath $artifact -PathType Leaf)) {
        throw "Expected installer was not produced: $artifact"
    }
    $digest = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash.ToUpperInvariant()
    $checksumPath = "$artifact.sha256"
    "$digest  $(Split-Path -Leaf $artifact)" | Set-Content -LiteralPath $checksumPath -Encoding ASCII
    Write-Output "Release $($rootManifest.version) created."
    Write-Output "Installer: $artifact"
    Write-Output "SHA-256: $digest"
    Write-Output "Checksum file: $checksumPath"
} finally {
    foreach ($name in $environmentNames) {
        [Environment]::SetEnvironmentVariable($name, $oldEnvironment[$name], 'Process')
    }
}
