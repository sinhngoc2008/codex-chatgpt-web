#!/usr/bin/env bash
# Build a native Linux AppImage without modifying an installed application.
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: scripts/release.sh [--skip-install] [--run-tests]
                          [--bun-path PATH] [--node-path PATH]

Build the Linux AppImage for the current architecture (x64 or arm64).
If the system Bun does not match package.json, npm installs the pinned Bun
in launcher/build/release-bun for reuse. The system Bun is unaffected.
On Debian/Ubuntu, install the build prerequisites first:
  sudo apt-get install build-essential curl meson ninja-build pkg-config \
    libglib2.0-dev libgdk-pixbuf-2.0-dev binutils xz-utils
--run-tests also runs the packaged application smoke test (requires xvfb-run).
EOF
}

fail() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

repository=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
launcher="$repository/launcher"
bun_path=
node_path=node
skip_install=false
run_tests=false

while (( $# )); do
    case "$1" in
        --skip-install) skip_install=true; shift ;;
        --run-tests) run_tests=true; shift ;;
        --bun-path|--node-path)
            (( $# >= 2 )) && [[ -n "$2" ]] || fail "$1 requires a path."
            if [[ "$1" == --bun-path ]]; then
                bun_path=$2
            else
                node_path=$2
            fi
            shift 2
            ;;
        --help|-h) usage; exit 0 ;;
        *) fail "Unknown argument: $1 (see --help)." ;;
    esac
done

[[ $(uname -s) == Linux ]] || fail 'Linux is required to build an AppImage.'
case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail 'Only Linux x64 and arm64 are supported.' ;;
esac

node_path=$(command -v "$node_path") || fail 'Node.js was not found. Use --node-path.'
node_path=$(realpath -- "$node_path")
export PATH="$(dirname -- "$node_path"):$PATH"
if [[ -n "$bun_path" ]]; then
    bun_path=$(command -v "$bun_path") || fail 'The specified Bun executable was not found.'
    bun_path=$(realpath -- "$bun_path")
fi

cd "$repository"
version=$("$node_path" -p 'require("./package.json").version')
launcher_version=$("$node_path" -p 'require("./launcher/package.json").version')
required_bun=$("$node_path" -p '(/^bun@(\d+\.\d+\.\d+)$/.exec(require("./package.json").packageManager) || [])[1] || ""')
[[ "$version" == "$launcher_version" ]] || fail 'Root and launcher package versions must match.'
[[ -n "$required_bun" ]] || fail 'package.json must pin an exact Bun version.'
[[ $("$node_path" -p 'process.platform + "/" + process.arch') == "linux/$arch" ]] || fail 'Node.js architecture must match the Linux host.'

if [[ -z "$bun_path" ]]; then
    bun_path=$(command -v bun || true)
    actual_bun=
    if [[ -n "$bun_path" ]]; then
        actual_bun=$("$bun_path" --version 2>/dev/null) || actual_bun=
    fi
    if [[ "$actual_bun" != "$required_bun" ]]; then
        printf 'System Bun: %s; release requires %s.\n' "${actual_bun:-unavailable}" "$required_bun"
        bun_cache="$launcher/build/release-bun/$required_bun/$arch"
        bun_package="@oven/bun-linux-$arch"
        bun_path="$bun_cache/node_modules/$bun_package/bin/bun"
        if [[ ! -x "$bun_path" ]] || [[ $("$bun_path" --version 2>/dev/null) != "$required_bun" ]]; then
            command -v npm >/dev/null || fail 'Install npm to obtain the pinned Bun, or use --bun-path.'
            mkdir -p "$bun_cache"
            printf 'Installing Bun %s into %s\n' "$required_bun" "$bun_cache"
            npm install --prefix "$bun_cache" --no-save --no-package-lock \
                --ignore-scripts --no-audit --no-fund "$bun_package@$required_bun" \
                || fail "Could not install Bun $required_bun. Use --bun-path to select it manually."
        else
            printf 'Reusing cached Bun %s.\n' "$required_bun"
        fi
    fi
fi

bun_path=$(realpath -- "$bun_path")
actual_bun=$("$bun_path" --version) || fail "Could not execute Bun: $bun_path"
[[ "$actual_bun" == "$required_bun" ]] || fail "Expected Bun $required_bun, received $actual_bun."
export PATH="$(dirname -- "$bun_path"):$PATH"
export CODEX_WEB_GPT_BUN="$bun_path"

for dependency in curl meson ninja pkg-config sha256sum tar xz nm install cc; do
    command -v "$dependency" >/dev/null || fail "Missing build prerequisite: $dependency (see --help)."
done
pkg-config --exists glib-2.0 gdk-pixbuf-2.0 || fail 'Missing GLib or GdkPixbuf development libraries (see --help).'
if "$run_tests"; then
    command -v xvfb-run >/dev/null || fail 'Install xvfb to run the package smoke test.'
fi

printf 'Building Codex Web GPT %s for Linux %s using Bun %s and Node.js %s\n' \
    "$version" "$arch" "$actual_bun" "$("$node_path" --version)"

if ! "$skip_install"; then
    "$bun_path" install --frozen-lockfile
    (cd "$launcher" && "$bun_path" install --frozen-lockfile)
fi

# The release helpers normally export their paths through GITHUB_ENV in CI.
# Supply those paths directly for local builds.
unset GITHUB_ENV APPIMAGE_TOOLS_PATH
export CODEX_WEB_GPT_LINUX_LIBNOTIFY_OUTPUT="$launcher/build/linux-libs/libnotify.so.4"
export CODEX_WEB_GPT_LINUX_LIBNOTIFY="$CODEX_WEB_GPT_LINUX_LIBNOTIFY_OUTPUT"
export CODEX_WEB_GPT_APPIMAGE_TOOLS_OUTPUT="$launcher/build/appimage-tools"
"$repository/scripts/prepare-linux-libnotify.sh"
"$bun_path" run launcher/scripts/prepare-linux-appimage-tools.cjs
export APPIMAGE_TOOLS_PATH="$CODEX_WEB_GPT_APPIMAGE_TOOLS_OUTPUT"

"$bun_path" run typecheck
if "$run_tests"; then
    "$bun_path" run test
    "$bun_path" run launcher:test
fi
(cd "$launcher" && "$bun_path" run package:linux)

artifact_name="codex-web-gpt-$version-linux-$arch.AppImage"
artifact="$launcher/artifacts/$artifact_name"
[[ -s "$artifact" ]] || fail "Expected AppImage was not produced: $artifact"
if "$run_tests"; then
    "$bun_path" run app:smoke
fi

(cd "$launcher/artifacts" && sha256sum -- "$artifact_name" > "$artifact_name.sha256")
printf 'Release %s created.\nAppImage: %s\nChecksum: %s.sha256\n' "$version" "$artifact" "$artifact"
