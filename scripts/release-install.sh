#!/usr/bin/env bash
# Install a locally built Linux release, keeping the previous launcher available.
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: scripts/release-install.sh [APPIMAGE]
       scripts/release-rollback.sh

Install the local AppImage and verify its adjacent .sha256 file.
Default: launcher/artifacts/codex-web-gpt-<package-version>-linux-<arch>.AppImage
Quit Codex Web GPT before installing or rolling back. Start it manually afterward.
Requires Bash, Python 3, flock, and standard Linux utilities (Node.js for the default artifact).

Optional environment overrides (same as install-launcher.sh):
  CODEX_WEB_GPT_LIB_DIR, CODEX_WEB_GPT_BIN_DIR, XDG_DATA_HOME,
  CODEX_CHATGPT_WEB_HOME
EOF
}

fail() {
    printf 'Error: %s\n' "$*" >&2
    exit 1
}

rollback=false
case "${1:-}" in
    -h|--help) usage; exit 0 ;;
    --rollback) rollback=true; shift ;;
esac
if "$rollback"; then
    (( $# == 0 )) || fail 'Rollback takes no arguments.'
else
    (( $# <= 1 )) || fail 'Specify at most one AppImage (see --help).'
    [[ "${1:-}" != -* ]] || fail "Unknown argument: $1 (see --help)."
fi

[[ $(uname -s) == Linux ]] || fail 'Linux is required.'
case "$(uname -m)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) fail 'Only Linux x64 and arm64 are supported.' ;;
esac
for dependency in flock python3 sha256sum realpath pgrep; do
    command -v "$dependency" >/dev/null || fail "Missing prerequisite: $dependency"
done

repository=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
lib_dir=$(realpath -m -- "${CODEX_WEB_GPT_LIB_DIR:-$HOME/.local/lib/codex-web-gpt}")
bin_dir=$(realpath -m -- "${CODEX_WEB_GPT_BIN_DIR:-$HOME/.local/bin}")
data_dir=$(realpath -m -- "${XDG_DATA_HOME:-$HOME/.local/share}")
core_home="${CODEX_CHATGPT_WEB_HOME:-$HOME/.codex-chatgpt-web}"
wrapper="$bin_dir/codex-web-gpt"
previous="$lib_dir/.release-previous-wrapper"

require_closed_launcher() {
    local descriptor="$core_home/runtime/launcher-browser.json" pid= argument
    if [[ -f "$descriptor" ]]; then
        pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$descriptor" | head -n 1)
    fi
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
        fail 'Quit Codex Web GPT before changing the installed release.'
    fi
    # Match an actual AppImage argument, not shell command text mentioning its path.
    while IFS= read -r pid; do
        [[ -r "/proc/$pid/cmdline" ]] || continue
        while IFS= read -r -d '' argument; do
            if [[ "$argument" == */'Codex Web GPT.AppImage' ]]; then
                fail 'Quit Codex Web GPT before changing the installed release.'
            fi
        done < "/proc/$pid/cmdline" 2>/dev/null || true
    done < <(pgrep -u "$(id -u)" -f '[C]odex Web GPT\.AppImage' || true)
}

# Validate the standard launcher wrapper without executing its contents.
# This also accepts wrappers produced by install-launcher.sh and the app updater.
validate_wrapper() {
    python3 - "$1" "$wrapper" <<'PY'
import os
import shlex
import sys

source, stable_wrapper = sys.argv[1:]
try:
    with open(source, encoding="utf-8") as file:
        lines = [shlex.split(line) for line in file if line.strip()]
    executable = [line[1].split("=", 1)[1] for line in lines
                  if len(line) == 2 and line[0] == "export"
                  and line[1].startswith("CODEX_WEB_GPT_LAUNCHER_EXECUTABLE=")]
    images = [line[1].split("=", 1)[1] for line in lines
              if len(line) == 2 and line[0] == "export"
              and line[1].startswith("CODEX_WEB_GPT_APPIMAGE=")]
    commands = [line for line in lines if line and line[0] == "exec"]
    if (executable != [stable_wrapper] or len(images) != 1 or len(commands) != 1
            or len(commands[0]) != 4 or commands[0][2:] != [images[0], "$@"]):
        raise ValueError("unsupported launcher wrapper format")
    for path in (commands[0][1], images[0]):
        if not (os.path.isabs(path) and os.path.isfile(path) and os.access(path, os.X_OK)):
            raise ValueError(f"missing executable: {path}")
except (OSError, ValueError) as error:
    sys.exit(f"Invalid launcher wrapper {source}: {error}")
PY
}

require_closed_launcher
mkdir -p -- "$lib_dir" "$bin_dir"
exec 9> "$lib_dir/.release-lock"
flock -n 9 || fail 'Another release installation or rollback is in progress.'
require_closed_launcher

stage=
wrapper_next=
cleanup() {
    if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
    if [[ -n "$wrapper_next" ]]; then rm -f -- "$wrapper_next"; fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if "$rollback"; then
    [[ -f "$previous" ]] || fail 'No previous release is available.'
    validate_wrapper "$previous" || fail 'The previous installation is unavailable.'
    if cmp -s -- "$previous" "$wrapper"; then
        printf 'The previous release is already active.\n'
        exit 0
    fi
    wrapper_next=$(mktemp "$bin_dir/.codex-web-gpt.XXXXXX")
    install -m 0755 -- "$previous" "$wrapper_next"
    require_closed_launcher
    mv -Tf -- "$wrapper_next" "$wrapper"
    printf 'Previous release restored. Start with %s\n' "$wrapper"
    exit 0
fi

if (( $# == 1 )); then
    artifact=$(realpath -- "$1") || fail 'AppImage path does not exist.'
else
    command -v node >/dev/null || fail 'Node.js is required to resolve the default artifact.'
    version=$(node -p 'require(process.argv[1]).version' "$repository/package.json")
    artifact="$repository/launcher/artifacts/codex-web-gpt-$version-linux-$arch.AppImage"
fi
asset=$(basename -- "$artifact")
[[ "$asset" =~ ^codex-web-gpt-([0-9][A-Za-z0-9._-]*)-linux-$arch\.AppImage$ ]] \
    || fail "Expected a Codex Web GPT AppImage for Linux $arch: $asset"
version=${BASH_REMATCH[1]}
[[ -s "$artifact" && -f "$artifact.sha256" ]] || fail "Missing AppImage or checksum: $artifact"
expected=$(awk -v asset="$asset" '$2 == asset || $2 == "*" asset { print $1 }' "$artifact.sha256")
[[ "$expected" =~ ^[[:xdigit:]]{64}$ ]] || fail "Invalid SHA-256 entry for $asset"
expected=${expected,,}

# Stage the verified image and its own runner before publishing the installation.
# Content-specific directories allow multiple builds of the same version to coexist.
stage=$(mktemp -d "$lib_dir/.release-stage.XXXXXX")
mkdir -- "$stage/release" "$stage/extract"
image_name='Codex Web GPT.AppImage'
install -m 0755 -- "$artifact" "$stage/release/$image_name"
actual=$(sha256sum < "$stage/release/$image_name")
[[ "${actual%% *}" == "$expected" ]] || fail "SHA-256 verification failed for $asset"

release_dir="$lib_dir/local-$version-$expected"
target="$release_dir/$image_name"
runner="$release_dir/run-appimage"
if [[ -e "$wrapper" ]]; then
    validate_wrapper "$wrapper" || fail 'Cannot preserve the current installation for rollback.'
fi

shell_quote() {
    printf "'"
    printf '%s' "$1" | sed "s/'/'\\\\''/g"
    printf "'"
}
wrapper_next=$(mktemp "$bin_dir/.codex-web-gpt.XXXXXX")
{
    printf '%s\n' '#!/bin/sh' 'set -eu'
    printf 'export CODEX_WEB_GPT_LAUNCHER_EXECUTABLE=%s\n' "$(shell_quote "$wrapper")"
    printf 'export CODEX_WEB_GPT_APPIMAGE=%s\n' "$(shell_quote "$target")"
    printf 'exec %s %s "$@"\n' "$(shell_quote "$runner")" "$(shell_quote "$target")"
} > "$wrapper_next"
chmod 0755 "$wrapper_next"

if cmp -s -- "$wrapper_next" "$wrapper"; then
    installed=$(sha256sum < "$target")
    [[ "${installed%% *}" == "$expected" ]] || fail 'The active release is corrupted.'
    printf 'This release is already installed.\n'
    exit 0
fi

(cd "$stage/extract" && "$stage/release/$image_name" --appimage-extract >/dev/null)
extracted="$stage/extract/squashfs-root"
runner_source=$(find "$extracted" -type f -path '*/app.asar.unpacked/assets/linux-appimage-runner.sh' -print -quit)
[[ -n "$runner_source" ]] || fail 'The AppImage does not contain its Linux runner.'
install -m 0755 -- "$runner_source" "$stage/release/run-appimage"
icon_source=$(find "$extracted" -type f -path '*/512x512/*' -name '*.png' -print -quit)
if [[ -z "$icon_source" ]]; then
    icon_source=$(find "$extracted" -type f -name '*.png' -print -quit)
fi
[[ -n "$icon_source" ]] || fail 'The AppImage does not contain a PNG icon.'

if [[ -e "$release_dir" ]]; then
    [[ -x "$target" && -x "$runner" ]] || fail "Incomplete existing release: $release_dir"
    installed=$(sha256sum < "$target")
    [[ "${installed%% *}" == "$expected" ]] \
        && cmp -s -- "$runner" "$stage/release/run-appimage" \
        || fail "Existing release differs from the verified artifact: $release_dir"
else
    mv -T -- "$stage/release" "$release_dir"
fi

# Keep the stable desktop entry and icon used by the existing installation.
# Provide them on a fresh install without modifying user-customized entries.
applications_dir="$data_dir/applications"
icon_dir="$data_dir/icons/hicolor/512x512/apps"
mkdir -p -- "$applications_dir" "$icon_dir"
if [[ ! -e "$icon_dir/codex-web-gpt.png" ]]; then
    install -m 0644 -- "$icon_source" "$icon_dir/codex-web-gpt.png"
fi
if [[ ! -e "$applications_dir/codex-web-gpt.desktop" ]]; then
    desktop_wrapper=$(printf '%s' "$wrapper" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/`/\\`/g' -e 's/\$/\\$/g' -e 's/%/%%/g')
    cat > "$stage/codex-web-gpt.desktop" <<EOF
[Desktop Entry]
Type=Application
Version=1.0
Name=Codex Web GPT
Comment=ChatGPT Web models inside the native Codex harness
Exec="$desktop_wrapper"
Icon=codex-web-gpt
Terminal=false
Categories=Development;
StartupWMClass=codex-web-gpt
EOF
    install -m 0644 -- "$stage/codex-web-gpt.desktop" "$applications_dir/codex-web-gpt.desktop"
fi

require_closed_launcher
if [[ -f "$wrapper" ]]; then
    install -m 0755 -- "$wrapper" "$stage/previous-wrapper"
    mv -Tf -- "$stage/previous-wrapper" "$previous"
fi
mv -Tf -- "$wrapper_next" "$wrapper"
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$applications_dir" >/dev/null 2>&1 || true
fi
printf 'Installed %s\nStart with %s\n' "$target" "$wrapper"
if [[ -f "$previous" ]]; then
    printf 'Rollback available: scripts/release-rollback.sh\n'
fi
