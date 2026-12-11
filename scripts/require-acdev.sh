require_acdev() {
  local version
  version=$(acdev --version) || return
  version=${version%%$'\n'*}
  if [[ "$version" != 1.2.3-ces.11 ]]; then
    printf 'acdev 1.2.3-ces.11 is required (found %s).\n' "$version" >&2
    return 1
  fi
}
