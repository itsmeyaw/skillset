#!/bin/sh
# Install Skillset. Needs Node.js >= 22.20.0, npm and git.
#   curl -fsSL https://skillset.itsmeyaw.id/install.sh | sh
# Pin a version: curl -fsSL <url> | SKILLSET_VERSION=x.y.z sh
# Everything is inside main, called on the last line, so a truncated download runs nothing.

main() {
  set -eu
  pkg="@itsmeyaw/skillset"
  version="${SKILLSET_VERSION:-latest}"
  failed=0

  if ! command -v git >/dev/null 2>&1; then
    echo "error: git not found. Install it from https://git-scm.com/downloads" >&2
    failed=1
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "error: node not found. Install Node.js 22.20.0 or later from https://nodejs.org" >&2
    failed=1
  elif ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=20)?0:1)'; then
    echo "error: node $(node --version) is too old. Skillset needs 22.20.0 or later (https://nodejs.org)" >&2
    failed=1
  elif ! command -v npm >/dev/null 2>&1; then
    echo "error: npm not found. It ships with Node.js (https://nodejs.org)" >&2
    failed=1
  fi
  [ "$failed" -eq 0 ] || exit 1

  echo "Installing $pkg@$version ..."
  if ! out=$(npm install -g "$pkg@$version" 2>&1); then
    printf '%s\n' "$out" >&2
    case $out in
      *EACCES*)
        echo >&2
        echo "npm cannot write to its global directory. Either:" >&2
        echo "  - use a Node version manager (https://github.com/nvm-sh/nvm or https://fnm.vercel.app), or" >&2
        echo "  - install somewhere you own: npm config set prefix ~/.local, then add ~/.local/bin to PATH" >&2
        ;;
    esac
    exit 1
  fi

  dir="$(npm prefix -g)/bin"
  case ":$PATH:" in
    *":$dir:"*) ;;
    *)
      echo "warning: $dir is not on your PATH. Add it, for example:" >&2
      echo "  export PATH=\"$dir:\$PATH\"" >&2
      ;;
  esac

  if ! installed=$("$dir/skillset" --version 2>&1); then
    echo "error: $pkg installed, but running $dir/skillset --version failed:" >&2
    printf '%s\n' "$installed" >&2
    exit 1
  fi

  echo
  echo "Installed: $installed"
  echo "Run 'skillset --help' to see the commands."
  echo
  echo "To enable shell completion:"
  # shortcut: $SHELL is the login shell, not always the running one, so the hint can be wrong; upgrade if users report it.
  case ${SHELL:-} in
    */bash)
      echo "  grep -q '###-begin-skillset-completions-###' ~/.bashrc 2>/dev/null || skillset --completions bash >> ~/.bashrc"
      ;;
    */zsh)
      echo "  mkdir -p ~/.zsh/completions && skillset --completions zsh > ~/.zsh/completions/_skillset"
      echo "  then add this line to ~/.zshrc before compinit: fpath=(~/.zsh/completions \$fpath)"
      ;;
    */fish)
      echo "  mkdir -p ~/.config/fish/completions && skillset --completions fish > ~/.config/fish/completions/skillset.fish"
      ;;
    *)
      echo "  skillset --completions <bash|zsh|fish>   (prints the script; its header says where to put it)"
      ;;
  esac
}

main "$@"
