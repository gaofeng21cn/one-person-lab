#!/usr/bin/env bash
set -euo pipefail

REPO_URL=${OPL_REPO_URL:-https://github.com/gaofeng21cn/one-person-lab.git}
INSTALL_DIR=${OPL_INSTALL_DIR:-$HOME/.opl/one-person-lab}
BRANCH=${OPL_INSTALL_BRANCH:-main}
CARRIER_ONLY=${OPL_CARRIER_ONLY:-0}
ENSURE_NODE_ONLY=0
INSTALL_SOURCE_MODE=${OPL_INSTALL_SOURCE_MODE:-auto}
MANAGED_TOOLCHAIN_ROOT=${OPL_MANAGED_TOOLCHAIN_ROOT:-$HOME/.opl/toolchain}
MANAGED_NODE_VERSION=${OPL_MANAGED_NODE_VERSION:-v26.13.1}
MANAGED_NODE_VERSION=v${MANAGED_NODE_VERSION#v}
PREFILLED_NODE_MODULES_DIR=${OPL_PREFILLED_NODE_MODULES_DIR:-}
INSTALL_SOURCE_MARKER=.opl-install-source
INSTALL_SOURCE_IDENTITY=.opl-framework-installed-source-identity.json
LEGACY_GLOBAL_PACKAGE=opl-framework-shared
ARCHIVE_TMP_TO_CLEAN=
ARCHIVE_EXTRACT_ROOT_TO_CLEAN=
PREEXISTING_OPL_PATH=$(command -v opl 2>/dev/null || true)
SYSTEM_GIT_PATH=${OPL_SYSTEM_GIT_PATH:-/usr/bin/git}
XCODE_SELECT=${OPL_XCODE_SELECT:-/usr/bin/xcode-select}
OPL_MIRROR_BASE_URL=${OPL_MIRROR_BASE_URL:-${OPL_DL_MIRROR_BASE_URL:-https://dl.medopl.com}}

HEADLESS=0
WITH_APP=0
APP_ARGS=()
for arg in "$@"; do
  case "$arg" in
    --ensure-node)
      ENSURE_NODE_ONLY=1
      ;;
    --carrier-only)
      CARRIER_ONLY=1
      ;;
    --headless)
      HEADLESS=1
      ;;
    --with-app)
      WITH_APP=1
      ;;
    --skip-packages|--skip-engines|--skip-native-helper-repair|--no-online-runtime)
      # Framework v2 bootstrap only installs and verifies OPL Base.
      ;;
    --yes|--open|--no-open)
      APP_ARGS+=("$arg")
      ;;
    *)
      printf 'Unsupported Framework installer option: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done
if [ "$HEADLESS" = "1" ] && [ "$WITH_APP" = "1" ]; then
  printf '%s\n' '--headless and --with-app are mutually exclusive.' >&2
  exit 1
fi
if [ "${#APP_ARGS[@]}" -ne 0 ] && [ "$WITH_APP" != "1" ]; then
  printf '%s\n' 'App installation options require --with-app.' >&2
  exit 1
fi

case "$INSTALL_SOURCE_MODE" in
  auto|archive)
    ;;
  *)
    printf 'Unsupported OPL_INSTALL_SOURCE_MODE: %s\n' "$INSTALL_SOURCE_MODE" >&2
    printf 'Expected one of: auto, archive\n' >&2
    exit 1
    ;;
esac

log() {
  printf '==> %s\n' "$1"
}

mirror_enabled() {
  [ "${OPL_DISABLE_MIRROR:-0}" != "1" ] \
    && [ "${OPL_DL_MIRROR_DISABLED:-0}" != "1" ] \
    && [ "${OPL_DL_MIRROR_DISABLED:-}" != "true" ] \
    && [ -n "${OPL_MIRROR_BASE_URL%/}" ] \
    && [ "${OPL_MIRROR_BASE_URL}" != "off" ]
}

mirror_base_url() {
  printf '%s\n' "${OPL_MIRROR_BASE_URL%/}"
}

is_darwin() {
  [ "$(uname -s)" = "Darwin" ]
}

node_darwin_arch() {
  case "$(uname -m)" in
    arm64|aarch64)
      printf 'arm64\n'
      ;;
    x86_64|amd64)
      printf 'x64\n'
      ;;
    *)
      return 1
      ;;
  esac
}

managed_node_dir() {
  local arch
  arch=$(node_darwin_arch) || return 1
  printf '%s/node-%s-darwin-%s\n' "$MANAGED_TOOLCHAIN_ROOT" "$MANAGED_NODE_VERSION" "$arch"
}

prepend_managed_node_if_present() {
  local node_dir
  node_dir=$(managed_node_dir 2>/dev/null) || return 0
  if [ -x "$node_dir/bin/node" ] && [ -x "$node_dir/bin/npm" ]; then
    PATH="$node_dir/bin:$PATH"
    export PATH
  fi
}

# Canonical bootstrap admission for the eMudhra SPKI mitigation and active Node
# lines: https://nodejs.org/en/blog/vulnerability/october-2026-security-releases
# The installer runs before the repository exists, so this predicate belongs in
# the existing single-file bootstrap rather than a second runtime registry.
node_version_is_usable() {
  local version major minor patch
  version=${1#v}
  [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || return 1
  major=$((10#${BASH_REMATCH[1]}))
  minor=$((10#${BASH_REMATCH[2]}))
  patch=$((10#${BASH_REMATCH[3]}))
  case "$major" in
    22) [ "$minor" -gt 23 ] || { [ "$minor" -eq 23 ] && [ "$patch" -ge 4 ]; } ;;
    24) [ "$minor" -gt 22 ] || { [ "$minor" -eq 22 ] && [ "$patch" -ge 3 ]; } ;;
    26) [ "$minor" -gt 13 ] || { [ "$minor" -eq 13 ] && [ "$patch" -ge 1 ]; } ;;
    *) [ "$major" -gt 26 ] ;;
  esac
}

node_is_usable() {
  local node_binary version
  node_binary=$(type -P node) || return 1
  command -v npm >/dev/null 2>&1 || return 1
  # Probe the selected executable itself. Electron in Node mode still has an
  # Electron TLS/runtime identity and must not masquerade as standalone Node.
  version=$(env -u NODE_OPTIONS "$node_binary" -p 'process.versions.electron ? "" : process.versions.node' 2>/dev/null) || return 1
  node_version_is_usable "$version"
}

install_managed_node() {
  local arch node_dir archive_name archive_url
  node_version_is_usable "$MANAGED_NODE_VERSION" || {
    printf 'Managed Node.js version is not admitted by the bootstrap security policy: %s\n' "$MANAGED_NODE_VERSION" >&2
    return 1
  }
  arch=$(node_darwin_arch) || {
    printf 'One Person Lab cannot prepare managed Node.js on this Mac architecture: %s\n' "$(uname -m)" >&2
    return 1
  }
  archive_name="node-$MANAGED_NODE_VERSION-darwin-$arch.tar.gz"
  node_dir="$MANAGED_TOOLCHAIN_ROOT/${archive_name%.tar.gz}"
  archive_url="${OPL_MANAGED_NODE_URL:-https://nodejs.org/dist/$MANAGED_NODE_VERSION/$archive_name}"
  if [ -n "${OPL_MANAGED_NODE_URL:-}" ] && [ -z "${OPL_MANAGED_NODE_SHA256:-}" ]; then
    printf 'A custom Node.js archive URL requires OPL_MANAGED_NODE_SHA256.\n' >&2
    return 1
  fi
  log "Preparing One Person Lab managed Node.js $MANAGED_NODE_VERSION"
  (
    set -euo pipefail
    staging=$(mktemp -d "${TMPDIR:-/tmp}/opl-managed-node.XXXXXX")
    trap 'rm -rf "$staging"' EXIT
    expected=${OPL_MANAGED_NODE_SHA256:-}
    if [ -z "$expected" ]; then
      if ! curl --http1.1 --connect-timeout 8 --max-time 60 --retry 1 -fsSL \
        "https://nodejs.org/dist/$MANAGED_NODE_VERSION/SHASUMS256.txt" -o "$staging/SHASUMS256.txt" 2>/dev/null; then
        if mirror_enabled; then
          curl --http1.1 --connect-timeout 10 --max-time 60 --retry 2 --retry-delay 1 -fsSL \
            "$(mirror_base_url)/nodejs-dist/$MANAGED_NODE_VERSION/SHASUMS256.txt" -o "$staging/SHASUMS256.txt" || exit 1
        else
          curl --http1.1 --connect-timeout 20 --max-time 120 --retry 3 --retry-delay 2 --retry-all-errors -fsSL \
            "https://nodejs.org/dist/$MANAGED_NODE_VERSION/SHASUMS256.txt" -o "$staging/SHASUMS256.txt" || exit 1
        fi
      fi
      expected=$(awk -v name="$archive_name" '$2 == name { print $1 }' "$staging/SHASUMS256.txt")
    fi
    [[ "$expected" =~ ^[[:xdigit:]]{64}$ ]] || { printf 'Node.js archive checksum is missing or invalid.\n' >&2; exit 1; }
    expected=$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')
    downloaded_from_mirror=0
    if [ -z "${OPL_MANAGED_NODE_URL:-}" ] && mirror_enabled; then
      if curl --http1.1 --connect-timeout 10 --max-time 300 --speed-limit 16384 --speed-time 15 --retry 2 --retry-delay 1 -fsSL \
        "$(mirror_base_url)/nodejs-dist/$MANAGED_NODE_VERSION/$archive_name" -o "$staging/$archive_name" 2>/dev/null; then
        downloaded_from_mirror=1
      else
        rm -f "$staging/$archive_name"
      fi
    fi
    if [ "$downloaded_from_mirror" != "1" ]; then
      curl --http1.1 --connect-timeout 20 --max-time 300 --speed-limit 8192 --speed-time 20 --retry 3 --retry-delay 2 --retry-all-errors -fsSL "$archive_url" -o "$staging/$archive_name" || exit 1
    fi
    if command -v shasum >/dev/null 2>&1; then
      actual=$(shasum -a 256 "$staging/$archive_name" | awk '{ print $1 }') || exit 1
    else
      need_cmd sha256sum
      actual=$(sha256sum "$staging/$archive_name" | awk '{ print $1 }') || exit 1
    fi
    [ "$actual" = "$expected" ] || { printf 'Node.js archive checksum mismatch.\n' >&2; exit 1; }
    tar -xzf "$staging/$archive_name" -C "$staging" || exit 1
    selected="$staging/${archive_name%.tar.gz}"
    version=$(env -u NODE_OPTIONS "$selected/bin/node" -p 'process.versions.electron ? "" : process.versions.node') \
      || { printf 'Downloaded Node.js runtime cannot be executed.\n' >&2; exit 1; }
    [ "v$version" = "$MANAGED_NODE_VERSION" ] && node_version_is_usable "$version" \
      || { printf 'Downloaded Node.js runtime identity does not match the admitted version.\n' >&2; exit 1; }
    [ -x "$selected/bin/npm" ] || { printf 'Downloaded Node.js runtime is missing npm.\n' >&2; exit 1; }
    mkdir -p "$MANAGED_TOOLCHAIN_ROOT" || exit 1
    rm -rf "$node_dir" || exit 1
    mv "$selected" "$node_dir" || exit 1
  ) || return 1
  prepend_managed_node_if_present
  node_is_usable || { printf 'Managed Node.js was verified but is not usable: %s\n' "$node_dir" >&2; return 1; }
}

ensure_node_runtime() {
  node_version_is_usable "$MANAGED_NODE_VERSION" || {
    printf 'Managed Node.js version is not admitted by the bootstrap security policy: %s\n' "$MANAGED_NODE_VERSION" >&2
    return 1
  }
  prepend_managed_node_if_present
  if node_is_usable; then
    return 0
  fi

  if is_darwin; then
    need_cmd curl
    need_cmd tar
    install_managed_node
    return 0
  fi

  printf 'A patched standalone Node.js runtime is required (22.23.4+, 24.22.3+, or 26.13.1+ on its active release line).\n' >&2
  return 1
}

git_is_usable() {
  command -v git >/dev/null 2>&1 || return 1
  if is_darwin && [ "$(command -v git)" = "$SYSTEM_GIT_PATH" ] && ! "$XCODE_SELECT" -p >/dev/null 2>&1; then
    return 1
  fi
  git --version >/dev/null 2>&1
}

request_command_line_tools() {
  if is_darwin && [ -x "$XCODE_SELECT" ]; then
    "$XCODE_SELECT" --install >/dev/null 2>&1 || true
    printf 'One Person Lab has opened the macOS Command Line Tools installer for Git-backed updates.\n' >&2
    printf 'You can continue using this existing One Person Lab checkout while the Apple installer finishes.\n' >&2
    printf 'Git-backed background maintenance will resume after Command Line Tools are ready.\n' >&2
  fi
}

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'Missing required command: %s\n' "$1" >&2
    printf '\n' >&2
    if is_darwin; then
      printf 'One Person Lab could not prepare the required macOS setup helper automatically.\n' >&2
      printf 'Please retry from the One Person Lab App after the current setup step finishes.\n' >&2
    elif command -v apt-get >/dev/null 2>&1; then
      printf 'One Person Lab needs git, Node.js, and npm before it can run the complete setup.\n' >&2
      printf 'Fastest Debian/Ubuntu setup:\n' >&2
      printf '  sudo apt-get update && sudo apt-get install -y git nodejs npm\n' >&2
    elif command -v dnf >/dev/null 2>&1; then
      printf 'One Person Lab needs git, Node.js, and npm before it can run the complete setup.\n' >&2
      printf 'Fastest Fedora/RHEL setup:\n' >&2
      printf '  sudo dnf install -y git nodejs npm\n' >&2
    elif command -v apk >/dev/null 2>&1; then
      printf 'One Person Lab needs git, Node.js, and npm before it can run the complete setup.\n' >&2
      printf 'Fastest Alpine setup:\n' >&2
      printf '  apk add --no-cache git nodejs npm\n' >&2
    else
      printf 'Install git, Node.js, and npm with your system package manager, then rerun this installer.\n' >&2
    fi
    printf '\n' >&2
    printf 'After that, rerun:\n' >&2
    printf '  curl -fsSL https://raw.githubusercontent.com/gaofeng21cn/one-person-lab/main/install.sh | bash\n' >&2
    exit 1
  fi
}

install_node_dependencies() {
  if [ -f package-lock.json ]; then
    if npm ci --fetch-retries=4 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=15000 "$@"; then
      return 0
    fi
    if [ -z "${NPM_CONFIG_REGISTRY:-}" ] && [ -z "${npm_config_registry:-}" ] && mirror_enabled; then
      log "Primary npm registry was unreachable; retrying lockfile-verified install via registry mirror"
      rm -rf node_modules
      npm ci --registry="https://registry.npmmirror.com" --fetch-retries=4 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=15000 "$@"
      return 0
    fi
    return 1
  else
    npm install "$@"
  fi
}

resolve_cli_prefix() {
  local existing_cli
  if [ -n "${OPL_NPM_GLOBAL_PREFIX:-}" ]; then
    printf '%s\n' "$OPL_NPM_GLOBAL_PREFIX"
    return 0
  fi
  existing_cli=$PREEXISTING_OPL_PATH
  if [ -n "$existing_cli" ] && [ "$(basename "$(dirname "$existing_cli")")" = "bin" ]; then
    dirname "$(dirname "$existing_cli")"
    return 0
  fi
  printf '%s\n' "$HOME/.local"
}

link_cli_carrier() {
  local cli_prefix legacy_path
  cli_prefix=$(resolve_cli_prefix)
  legacy_path="$cli_prefix/lib/node_modules/$LEGACY_GLOBAL_PACKAGE"
  if [ -e "$legacy_path" ] || [ -L "$legacy_path" ]; then
    log "Retiring legacy OPL CLI carrier"
    env npm_config_prefix="$cli_prefix" npm uninstall --global "$LEGACY_GLOBAL_PACKAGE" --ignore-scripts
  fi
  env npm_config_prefix="$cli_prefix" npm link "$@"
}

normalize_framework_source_commit() {
  local commit=${1:-}
  if [[ ! "$commit" =~ ^[0-9a-fA-F]{40}$ ]]; then
    return 1
  fi
  printf '%s\n' "$commit" | tr '[:upper:]' '[:lower:]'
}

resolve_archive_source_identity() {
  local commit archive_url commit_payload

  if [ -n "${OPL_FRAMEWORK_SOURCE_COMMIT:-}" ]; then
    commit=$(normalize_framework_source_commit "$OPL_FRAMEWORK_SOURCE_COMMIT") || {
      printf 'OPL_FRAMEWORK_SOURCE_COMMIT must be a complete 40-character Git SHA.\n' >&2
      exit 1
    }
    printf '%s|explicit_source_commit\n' "$commit"
    return 0
  fi

  if [ -n "${OPL_FRAMEWORK_SOURCE_REF:-}" ] && commit=$(normalize_framework_source_commit "$OPL_FRAMEWORK_SOURCE_REF" 2>/dev/null); then
    printf '%s|explicit_source_commit\n' "$commit"
    return 0
  fi

  if commit=$(normalize_framework_source_commit "$BRANCH" 2>/dev/null); then
    printf '%s|install_ref\n' "$commit"
    return 0
  fi

  archive_url=${OPL_SOURCE_ARCHIVE_URL:-}
  if [[ "$archive_url" =~ ([0-9a-fA-F]{40}) ]]; then
    commit=$(normalize_framework_source_commit "${BASH_REMATCH[1]}")
    printf '%s|source_archive_url\n' "$commit"
    return 0
  fi

  commit_payload=""
  if mirror_enabled; then
    commit_payload=$(curl --http1.1 --connect-timeout 10 --max-time 30 --retry 2 --retry-delay 1 -fsSL \
      "$(mirror_base_url)/github-api/repos/gaofeng21cn/one-person-lab/commits/$BRANCH" 2>/dev/null || true)
  fi
  if [ -z "$commit_payload" ]; then
    commit_payload=$(curl --http1.1 --connect-timeout 20 --max-time 60 --retry 3 --retry-delay 2 --retry-all-errors -fsSL \
      "https://api.github.com/repos/gaofeng21cn/one-person-lab/commits/$BRANCH")
  fi
  commit=$(printf '%s' "$commit_payload" | node -e '
    let payload = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { payload += chunk; });
    process.stdin.on("end", () => {
      try {
        const sha = JSON.parse(payload)?.sha;
        if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) process.exit(1);
        process.stdout.write(sha.toLowerCase());
      } catch {
        process.exit(1);
      }
    });
  ') || {
    printf 'Could not resolve an exact Framework commit for archive ref: %s\n' "$BRANCH" >&2
    printf 'Set OPL_FRAMEWORK_SOURCE_COMMIT to the expected 40-character SHA and retry.\n' >&2
    exit 1
  }
  commit=$(normalize_framework_source_commit "$commit") || {
    printf 'Resolved Framework archive commit was not a complete 40-character Git SHA.\n' >&2
    exit 1
  }
  printf '%s|github_commit_api\n' "$commit"
}

source_archive_url() {
  local source_commit=$1
  printf 'https://github.com/gaofeng21cn/one-person-lab/archive/%s.tar.gz\n' "$source_commit"
}

write_installed_source_identity() {
  local source_root=$1 install_mode=$2 framework_sha=$3 identity_source=$4
  local identity_path identity_tmp

  framework_sha=$(normalize_framework_source_commit "$framework_sha") || {
    printf 'Refusing to persist an invalid Framework source identity: %s\n' "$framework_sha" >&2
    exit 1
  }
  case "$install_mode" in
    archive|git)
      ;;
    *)
      printf 'Unsupported Framework install identity mode: %s\n' "$install_mode" >&2
      exit 1
      ;;
  esac
  case "$identity_source" in
    explicit_source_commit|install_ref|source_archive_url|github_commit_api|git_head)
      ;;
    *)
      printf 'Unsupported Framework install identity source: %s\n' "$identity_source" >&2
      exit 1
      ;;
  esac

  identity_path="$source_root/$INSTALL_SOURCE_IDENTITY"
  identity_tmp="$identity_path.tmp.$$"
  if [ -d "$identity_path" ] && [ ! -L "$identity_path" ]; then
    printf 'Framework source identity path must not be a directory: %s\n' "$identity_path" >&2
    exit 1
  fi
  rm -f "$identity_path" "$identity_tmp"
  (
    umask 077
    printf '{\n  "schema": "opl_framework_installed_source_identity.v1",\n  "framework_sha": "%s",\n  "install_mode": "%s",\n  "identity_source": "%s"\n}\n' \
      "$framework_sha" "$install_mode" "$identity_source" > "$identity_tmp"
  )
  if [ ! -f "$identity_tmp" ] || [ -L "$identity_tmp" ]; then
    printf 'Framework source identity temporary file is not a regular file: %s\n' "$identity_tmp" >&2
    exit 1
  fi
  mv "$identity_tmp" "$identity_path"
  if [ ! -f "$identity_path" ] || [ -L "$identity_path" ]; then
    printf 'Framework source identity is not a regular non-symlink file: %s\n' "$identity_path" >&2
    exit 1
  fi
}

write_git_source_identity() {
  local framework_sha identity_source
  if [ -n "${OPL_FRAMEWORK_SOURCE_COMMIT:-}" ]; then
    framework_sha=$OPL_FRAMEWORK_SOURCE_COMMIT
    identity_source=explicit_source_commit
  elif git_is_usable; then
    framework_sha=$(git -C "$INSTALL_DIR" rev-parse HEAD)
    identity_source=git_head
  elif [ -f "$INSTALL_DIR/$INSTALL_SOURCE_IDENTITY" ] && [ ! -L "$INSTALL_DIR/$INSTALL_SOURCE_IDENTITY" ]; then
    return 0
  else
    printf 'Cannot persist the installed Framework source identity without Git or OPL_FRAMEWORK_SOURCE_COMMIT.\n' >&2
    exit 1
  fi
  write_installed_source_identity "$INSTALL_DIR" git "$framework_sha" "$identity_source"
}

install_from_archive() {
  local archive_tmp extract_root source_dir source_identity source_commit identity_source archive_url
  archive_tmp=$(mktemp "${TMPDIR:-/tmp}/one-person-lab.XXXXXX")
  extract_root=$(mktemp -d "${TMPDIR:-/tmp}/one-person-lab-src.XXXXXX")
  ARCHIVE_TMP_TO_CLEAN=$archive_tmp
  ARCHIVE_EXTRACT_ROOT_TO_CLEAN=$extract_root
  trap cleanup_archive_tmp EXIT

  log "Downloading One Person Lab source archive into $INSTALL_DIR"
  source_identity=$(resolve_archive_source_identity)
  IFS='|' read -r source_commit identity_source <<< "$source_identity"
  archive_url=${OPL_SOURCE_ARCHIVE_URL:-$(source_archive_url "$source_commit")}
  archive_downloaded=0
  if mirror_enabled && [ "$archive_url" = "$(source_archive_url "$source_commit")" ]; then
    if curl --http1.1 --connect-timeout 10 --max-time 300 --speed-limit 16384 --speed-time 15 --retry 2 --retry-delay 1 -fsSL \
      "$(mirror_base_url)/framework-archive/${source_commit}.tar.gz" \
      -o "$archive_tmp" 2>/dev/null && tar -tzf "$archive_tmp" >/dev/null 2>&1; then
      archive_downloaded=1
    else
      rm -f "$archive_tmp"
    fi
  fi
  if [ "$archive_downloaded" != "1" ]; then
    curl --http1.1 --connect-timeout 20 --max-time 300 --speed-limit 8192 --speed-time 20 --retry 3 --retry-delay 2 --retry-all-errors -fsSL \
      "$archive_url" \
      -o "$archive_tmp"
  fi
  tar -xzf "$archive_tmp" -C "$extract_root"
  source_dir=$(find "$extract_root" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  if [ -z "$source_dir" ] || [ ! -d "$source_dir" ]; then
    printf 'Downloaded One Person Lab source archive did not contain an installable directory.\n' >&2
    exit 1
  fi
  printf 'archive\n' > "$source_dir/$INSTALL_SOURCE_MARKER"
  write_installed_source_identity "$source_dir" archive "$source_commit" "$identity_source"
  rm -rf "$INSTALL_DIR"
  mv "$source_dir" "$INSTALL_DIR"
  trap - EXIT
  cleanup_archive_tmp
}

cleanup_archive_tmp() {
  if [ -n "$ARCHIVE_TMP_TO_CLEAN" ]; then
    rm -f "$ARCHIVE_TMP_TO_CLEAN"
    ARCHIVE_TMP_TO_CLEAN=
  fi
  if [ -n "$ARCHIVE_EXTRACT_ROOT_TO_CLEAN" ]; then
    rm -rf "$ARCHIVE_EXTRACT_ROOT_TO_CLEAN"
    ARCHIVE_EXTRACT_ROOT_TO_CLEAN=
  fi
}

ensure_node_runtime
if [ "$ENSURE_NODE_ONLY" = "1" ]; then
  exit 0
fi

mkdir -p "$(dirname "$INSTALL_DIR")"

if [ "$INSTALL_SOURCE_MODE" = "archive" ]; then
  if [ -e "$INSTALL_DIR" ] && [ ! -f "$INSTALL_DIR/$INSTALL_SOURCE_MARKER" ]; then
    printf 'Install directory exists and cannot be replaced by explicit archive mode: %s\n' "$INSTALL_DIR" >&2
    printf 'Move it away or set OPL_INSTALL_DIR to another path.\n' >&2
    exit 1
  fi
  install_from_archive
elif [ -d "$INSTALL_DIR/.git" ]; then
  if ! git_is_usable; then
    if is_darwin; then
      request_command_line_tools
      log "Using existing One Person Lab checkout in $INSTALL_DIR"
    else
      printf 'One Person Lab needs Git to update the existing source checkout: %s\n' "$INSTALL_DIR" >&2
      exit 1
    fi
  else
    log "Updating One Person Lab in $INSTALL_DIR"
    git -C "$INSTALL_DIR" fetch --prune origin "$BRANCH"
    git -C "$INSTALL_DIR" checkout "$BRANCH"
    git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
  fi
elif [ -f "$INSTALL_DIR/$INSTALL_SOURCE_MARKER" ]; then
  install_from_archive
else
  if [ -e "$INSTALL_DIR" ]; then
    printf 'Install directory exists but is not a git checkout: %s\n' "$INSTALL_DIR" >&2
    printf 'Move it away or set OPL_INSTALL_DIR to another path.\n' >&2
    exit 1
  fi
  if ! git_is_usable; then
    if [ "$REPO_URL" = "https://github.com/gaofeng21cn/one-person-lab.git" ]; then
      install_from_archive
    elif is_darwin; then
      install_from_archive
    else
      need_cmd git
    fi
  else
  CLONE_TMP="${INSTALL_DIR}.tmp.$$"
  rm -rf "$CLONE_TMP"
  cleanup_clone_tmp() {
    rm -rf "$CLONE_TMP"
  }
  trap cleanup_clone_tmp EXIT
  log "Cloning One Person Lab into $INSTALL_DIR"
  if git clone --branch "$BRANCH" "$REPO_URL" "$CLONE_TMP"; then
    mv "$CLONE_TMP" "$INSTALL_DIR"
    trap - EXIT
  elif [ "$REPO_URL" = "https://github.com/gaofeng21cn/one-person-lab.git" ]; then
    rm -rf "$CLONE_TMP"
    trap - EXIT
    log "Git clone from GitHub failed; falling back to edge-mirrored source archive"
    install_from_archive
  else
    exit 1
  fi
  fi
fi

if [ ! -f "$INSTALL_DIR/$INSTALL_SOURCE_MARKER" ]; then
  write_git_source_identity
fi

cd "$INSTALL_DIR"

log "Installing OPL CLI"
if [ -n "$PREFILLED_NODE_MODULES_DIR" ]; then
  if [ ! -d "$PREFILLED_NODE_MODULES_DIR" ]; then
    printf 'Prefilled OPL dependencies directory does not exist: %s\n' "$PREFILLED_NODE_MODULES_DIR" >&2
    exit 1
  fi
  log "Restoring prefilled OPL dependencies"
  rm -rf node_modules
  cp -R "$PREFILLED_NODE_MODULES_DIR" node_modules
  if [ "$CARRIER_ONLY" != "1" ]; then
    npm run build
  fi
  link_cli_carrier --ignore-scripts
elif [ "$CARRIER_ONLY" = "1" ]; then
  install_node_dependencies --omit=dev --ignore-scripts
  link_cli_carrier --ignore-scripts
else
  install_node_dependencies
  link_cli_carrier
fi

if [ "$CARRIER_ONLY" = "1" ]; then
  log "OPL base carrier is ready"
  exit 0
fi

OPL_INSTALL_CLI="$(resolve_cli_prefix)/bin/opl"
log "Checking the installed OPL daemon"
"$OPL_INSTALL_CLI" daemon doctor --include-first-run

if command -v "${OPL_CODEX_BIN:-codex}" >/dev/null 2>&1; then
  if ! node "$INSTALL_DIR/scripts/register-codex-workbench.mjs" "$OPL_INSTALL_CLI" "$(command -v node)"; then
    log "OPL Apps registration in Codex was unavailable. Rerun the installer after checking the Codex configuration."
  fi
fi

log "OPL Framework is ready"
if [ "$WITH_APP" = "1" ]; then
  log "Running the One Person Lab App installer"
  set -- --desktop ${APP_ARGS[@]+"${APP_ARGS[@]}"}
  if is_darwin; then
    set -- "$@" --stable-macos-install
  fi
  if [ -n "${OPL_RELEASE_VERSION:-}" ]; then
    set -- "$@" --release-tag "v${OPL_RELEASE_VERSION#v}"
  fi
  export OPL_APP_RELEASE_REPO="${OPL_RELEASE_REPO:-${OPL_APP_RELEASE_REPO:-gaofeng21cn/one-person-lab-app}}"
  app_script_tmp=$(mktemp "${TMPDIR:-/tmp}/opl-app-install.XXXXXX")
  trap 'rm -f "$app_script_tmp"' EXIT
  if [ -z "${OPL_APP_INSTALL_SCRIPT_URL:-}" ] && mirror_enabled \
    && curl --http1.1 --connect-timeout 10 --max-time 60 --retry 2 -fsSL "$(mirror_base_url)/install/app.sh" -o "$app_script_tmp" 2>/dev/null \
    && [ -s "$app_script_tmp" ]; then
    :
  else
    curl --http1.1 --connect-timeout 20 --max-time 120 --retry 3 -fsSL "${OPL_APP_INSTALL_SCRIPT_URL:-https://raw.githubusercontent.com/gaofeng21cn/one-person-lab-app/main/install.sh}" -o "$app_script_tmp"
  fi
  bash "$app_script_tmp" "$@"
  exit 0
fi
printf '\nNext steps:\n'
printf '  1. Run "opl daemon doctor --include-first-run --json" to check the daemon and local Packages.\n'
printf '  2. Run "opl pack --help" for Package management, or see https://github.com/gaofeng21cn/one-person-lab-app for the desktop App.\n'
