#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: trust.sh --event NAME --association ASSOCIATION" >&2
  exit 2
}

event=""
association=""
while [ $# -gt 0 ]; do
  case $1 in
    --event) event=${2:-}; shift 2 ;;
    --association) association=${2:-}; shift 2 ;;
    *) usage ;;
  esac
done
[[ $event =~ ^[a-z_]{1,40}$ ]] || usage

answer() {
  echo "trusted=$1"
  echo "reason=$2"
  if [ "$1" = yes ]; then exit 0; fi
  exit 1
}

if [ "$event" = workflow_dispatch ]; then
  answer yes manual-start
fi
case $association in
  OWNER | COLLABORATOR) answer yes "$(tr '[:upper:]' '[:lower:]' <<< "$association")" ;;
  '') answer no no-association ;;
  *) answer no not-trusted ;;
esac
