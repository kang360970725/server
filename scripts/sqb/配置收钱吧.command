#!/bin/zsh
set -eu
cd "$(dirname "$0")"
exec /usr/bin/swift keychain.swift configure
