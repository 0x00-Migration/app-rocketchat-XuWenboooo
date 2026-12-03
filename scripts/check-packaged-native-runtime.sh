#!/usr/bin/env bash
# Verify the actual extracted Linux package without relying on host shared libraries.
set -euo pipefail
export LC_ALL=C

installed=$(realpath -- "${1:?Extracted Rocket.Chat package directory}")
node_lib="$installed/backend/node/lib"
loader="$node_lib/ld-linux-x86-64.so.2"
meteor_server="$installed/backend/meteor/programs/server"

native_count=0
while IFS= read -r -d '' addon; do
  # Several npm packages ship prebuilds for more than one operating system.
  case "$addon" in
    */prebuilds/linux-x64/*|*/prebuilds/linux-x64-*/*) ;;
    */prebuilds/*) continue ;;
  esac
  header=$(readelf -h -- "$addon" 2>/dev/null) || continue
  [[ "$header" == *'Advanced Micro Devices X86-64'* ]] || continue
  dynamic=$(readelf -d -- "$addon")
  [[ "$dynamic" != *'libc.musl-'* ]] || continue
  resolution=$("$loader" --inhibit-cache --library-path "$node_lib" --list "$addon")
  if ! awk -v package="$installed/" '/=> \// {
    path = $0
    sub(/^.*=> /, "", path)
    sub(/ \(0x[0-9a-f]+\)$/, "", path)
    if (index(path, package) != 1) { print "Unbundled native dependency: " path; failed = 1 }
  } END { exit failed }' <<< "$resolution"; then
    printf 'Native dependency check failed for %s\n' "$addon" >&2
    exit 1
  fi
  ((native_count+=1))
done < <(find "$meteor_server" -type f -name '*.node' -print0)
(( native_count > 0 ))
printf 'Verified loader paths for %s Linux x86-64 glibc native addon(s).\n' "$native_count"

"$loader" --library-path "$node_lib" "$installed/backend/node/bin/node" \
  --input-type=commonjs - "$meteor_server/npm/node_modules/sharp" <<'EOF'
const assert = require('node:assert/strict');
const sharp = require(process.argv[2]);

async function checkPng() {
  const source = { create: { width: 1, height: 1, channels: 3, background: '#047e82' } };
  const bytes = await sharp(source).png().toBuffer();
  assert.equal(bytes.subarray(1, 4).toString('ascii'), 'PNG');
  console.log(`Sharp ${sharp.versions.sharp} encoded a PNG using bundled libraries.`);
}

checkPng().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
EOF
