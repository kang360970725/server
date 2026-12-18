#!/bin/zsh
set -eu
cd "$(dirname "$0")/../.."
export PATH="$HOME/.local/share/nodejs/node22/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
exec node scripts/sqb/verify.cjs
