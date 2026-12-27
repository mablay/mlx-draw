#!/bin/bash
# Installs MLX Draw, or updates an existing copy.
#
#   curl -fsSL https://raw.githubusercontent.com/mablay/mlx-draw/main/install.sh | bash
#
# Missing tools are only installed after the user agrees. MLXDRAW_DIR changes
# the folder (default: ~/mlx-draw). Inside a clone, that clone is used.
set -euo pipefail

REPO_URL="https://github.com/mablay/mlx-draw.git"
NODE_WANTED="22.18+ or 24.12+"
PNPM_WANTED="9+"
UV_WANTED="0.9+"

fail() {
  printf '\n%s\n' "$*" >&2
  exit 1
}

# version_at_least 24.16.0 24 12: compares major and minor only.
version_at_least() {
  local major minor
  IFS=. read -r major minor _ <<<"$1"
  major=${major//[^0-9]/}
  minor=${minor//[^0-9]/}
  ((${major:-0} > $2 || (${major:-0} == $2 && ${minor:-0} >= $3)))
}

# Tools installed a moment ago are not on this shell's PATH yet.
extend_path() {
  PATH="$PATH:/opt/homebrew/bin:$HOME/.local/bin:${PNPM_HOME:-$HOME/Library/pnpm}:${PNPM_HOME:-$HOME/Library/pnpm}/bin"
  export PATH
  hash -r
}

# Reads from the terminal, because with `curl | bash` standard input is this
# script. Everything except an explicit yes is a no.
confirm() {
  local answer=""
  if ! (: </dev/tty) 2>/dev/null; then
    return 1
  fi
  printf '%s [y/N] ' "$1" >/dev/tty
  read -r answer </dev/tty || true
  [[ "$answer" == [yY] || "$answer" == [yY][eE][sS] ]]
}

check_mac() {
  [[ "$(uname -s)" == Darwin ]] || fail "MLX Draw only runs on a Mac."
  [[ "$(sysctl -n hw.optional.arm64 2>/dev/null)" == 1 ]] ||
    fail "MLX Draw needs a Mac with Apple Silicon (M1 or later)."
  [[ "$(uname -m)" == arm64 ]] ||
    fail "This terminal runs under Rosetta. Please use a terminal without it."
  version_at_least "$(sw_vers -productVersion)" 14 0 ||
    fail "MLX Draw needs macOS 14 or later."
}

# macOS ships a placeholder git that opens Apple's installer when it is run.
git_is_placeholder() {
  [[ "$(command -v git)" == /usr/bin/git ]] && ! xcode-select -p >/dev/null 2>&1
}

node_is_managed() {
  [[ -d "${NVM_DIR:-$HOME/.nvm}" ]] && return 0
  case "$(command -v node)" in
    *fnm* | *volta* | *asdf* | *mise*) return 0 ;;
  esac
  return 1
}

report() { printf '  %s %-5s %s\n' "$1" "$2" "$3"; }

# Prints the state of every tool and fills MISSING with those to install.
check_tools() {
  local version
  MISSING=()

  if ! command -v git >/dev/null || git_is_placeholder; then
    report ✗ git "not found"
    MISSING+=(git)
  else
    version=$(git --version)
    report ✓ git "${version#git version }"
  fi

  if ! command -v node >/dev/null; then
    report ✗ node "not found, $NODE_WANTED needed"
    MISSING+=(node)
  else
    version=$(node --version 2>/dev/null || true)
    version=${version#v}
    if version_at_least "$version" 24 12 ||
      { [[ "$version" == 22.* ]] && version_at_least "$version" 22 18; }; then
      report ✓ node "$version"
    else
      report ✗ node "${version:-unknown version} in $(command -v node), $NODE_WANTED needed"
      MISSING+=(node)
    fi
  fi

  check_simple_tool pnpm "$PNPM_WANTED" 9 0
  check_simple_tool uv "$UV_WANTED" 0 9
}

check_simple_tool() {
  local name=$1 wanted=$2 version
  if ! command -v "$name" >/dev/null; then
    report ✗ "$name" "not found"
    MISSING+=("$name")
    return
  fi
  # From /, so that no project setting in the current folder interferes.
  version=$(cd / && "$name" --version 2>/dev/null </dev/null || true)
  version=${version#"$name "}
  version=${version%% *}
  if version_at_least "$version" "$3" "$4"; then
    report ✓ "$name" "$version"
  else
    report ✗ "$name" "${version:-unknown version} in $(command -v "$name"), $wanted needed"
    MISSING+=("$name")
  fi
}

is_missing() { [[ " ${MISSING[*]-} " == *" $1 "* ]]; }

install_git() {
  printf "\nGit is part of Apple's Command Line Tools.\n"
  if confirm "Open Apple's installer for them?"; then
    xcode-select --install </dev/null || true
    fail "When Apple's installer has finished, run this script again."
  fi
  fail "Nothing was installed. To install Git yourself: xcode-select --install"
}

install_tools() {
  local commands=() command

  if is_missing git; then install_git; fi

  if is_missing node; then
    if node_is_managed; then
      fail "You use a version manager for Node.js. Please install Node.js 24 with it, for
example with 'nvm install 24', then run this script again in that terminal."
    elif ! command -v brew >/dev/null; then
      fail "Please install Node.js 24 from https://nodejs.org, then run this script again.
With Homebrew (https://brew.sh), this script can install it for you."
    elif command -v node >/dev/null; then
      printf '\nNote: a newer Node.js can become the default for your other projects too.\n'
    fi
  fi

  if command -v brew >/dev/null; then
    commands+=("brew install ${MISSING[*]}")
  else
    if is_missing pnpm; then
      commands+=("curl -fsSL https://get.pnpm.io/install.sh | sh -")
    fi
    if is_missing uv; then
      commands+=("curl -LsSf https://astral.sh/uv/install.sh | sh")
    fi
    printf '\nThese installers also add the tools to your shell profile.\n'
  fi

  printf '\nTo install what is missing:\n\n'
  printf '  %s\n' "${commands[@]}"
  printf '\n'
  confirm "Run this now?" ||
    fail "Nothing was installed. Install the tools yourself, then run this script again."

  for command in "${commands[@]}"; do
    bash -o pipefail -c "$command" </dev/null || fail "This command failed: $command"
  done

  extend_path
  printf '\nChecking again:\n\n'
  check_tools
  ((${#MISSING[@]} == 0)) ||
    fail "Still not usable: ${MISSING[*]}. If you just installed them, open a new terminal and
run this script again. An older version may also come first on your PATH."
}

# The clone this script file lies in, or nothing when it is piped into bash.
own_clone() {
  local source=${BASH_SOURCE[0]:-} folder
  [[ -f "$source" ]] || return 0
  folder=$(cd "$(dirname "$source")" && pwd)
  if [[ -e "$folder/.git" && -f "$folder/run.sh" ]]; then
    printf '%s' "$folder"
  fi
}

fetch_app() {
  local branch
  if [[ ! -e "$APP_DIR" ]]; then
    printf '\nDownloading MLX Draw to %s\n' "$APP_DIR"
    git clone "$REPO_URL" "$APP_DIR" </dev/null
    return
  fi

  if [[ ! -e "$APP_DIR/.git" || ! -f "$APP_DIR/backend/pyproject.toml" ]]; then
    fail "$APP_DIR already exists and is not a copy of MLX Draw.
Choose another folder by setting MLXDRAW_DIR."
  fi

  branch=$(git -C "$APP_DIR" branch --show-current)
  if [[ "$branch" != main ]]; then
    printf '\n%s is not on the main branch, so it is not updated.\n' "$APP_DIR"
  elif [[ -n "$(git -C "$APP_DIR" status --porcelain --untracked-files=no)" ]]; then
    printf '\n%s has local changes, so it is not updated.\n' "$APP_DIR"
  else
    printf '\nUpdating MLX Draw in %s\n' "$APP_DIR"
    git -C "$APP_DIR" pull --ff-only origin main </dev/null ||
      fail "The update failed. Your copy was left as it is."
  fi
}

main() {
  check_mac
  extend_path

  printf 'MLX Draw needs these tools:\n\n'
  check_tools
  if ((${#MISSING[@]} > 0)); then install_tools; fi

  APP_DIR=$(own_clone)
  APP_DIR=${APP_DIR:-${MLXDRAW_DIR:-$HOME/mlx-draw}}
  fetch_app

  printf '\nInstalling the packages of the web app\n'
  (cd "$APP_DIR" && pnpm install --frozen-lockfile </dev/null)

  printf '\nMLX Draw is installed. Start it with:\n\n  %q\n\n' "$APP_DIR/run.sh"
  printf 'The first start downloads Python 3.14 and packages for this app (about 0.3 GB)\n'
  printf 'and the core models (0.9 GB). An image model, chosen in the app, is about 7 GB.\n'
}

# On the last line, so that an interrupted download runs nothing.
main "$@"
