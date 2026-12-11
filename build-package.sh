#!/usr/bin/env bash
set -euo pipefail

project=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
bundle=$(realpath "${1:?Path to the Meteor bundle directory}")
node_archive=$(realpath "${2:?Path to node-v24.22.1-linux-x64.tar.xz}")
output=$(realpath -m "${3:?Path to a new package output directory}")
node_hash=6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6
node_prefix=node-v24.22.1-linux-x64

source "$project/scripts/require-acdev.sh"
require_acdev
[[ -f "$bundle/main.js" && -d "$bundle/programs/server/npm/node_modules" ]]
[[ ! -e "$output" && -d $(dirname -- "$output") ]]
printf '%s  %s\n' "$node_hash" "$node_archive" | sha256sum -c --strict
mkdir -m 700 -- "$output"
exec > >(tee "$output/package-build.log") 2>&1

stage="$output/source"
mkdir -p -- "$stage/backend" "$stage/meteor" "$stage/node"
cp -a -- "$project/.acde-sdk" "$project/acde.config.jsonc" "$project/acde.config.schema.json" \
  "$project/package.json" "$project/bun.lock" "$project/public" "$stage/"
cp -a -- "$project/server.mjs" "$stage/"
cp -a -- "$project/backend/mongo.mjs" "$stage/backend/"
cp -a -- "$project/licenses" "$stage/public/"
cp -a -- "$bundle/." "$stage/meteor/"
node --input-type=module - "$stage/meteor/package.json" <<'EOF'
import { readFile, writeFile } from 'node:fs/promises';

const path = process.argv[2];
const meteor = await readFile(path, 'utf8').then(JSON.parse, error => {
  if (error.code === 'ENOENT') return {};
  throw error;
});
// Dopame bundles its launcher as ESM. Meteor's own main.js is CommonJS.
await writeFile(path, JSON.stringify({ ...meteor, type: 'commonjs' }) + '\n');
EOF
tar -xJf "$node_archive" --strip-components=1 -C "$stage/node" \
  "$node_prefix/bin/node" "$node_prefix/LICENSE"
bash "$project/scripts/stage-node-runtime.sh" "$stage/node" "${ROCKETCHAT_NATIVE_CACHE:-$(dirname -- "$output")/node-linux-inputs}"
node_lib="$stage/node/lib"
[[ $("$node_lib/ld-linux-x86-64.so.2" --library-path "$node_lib" "$stage/node/bin/node" --version) == v24.22.1 ]]

cd -- "$stage"
bun install --frozen-lockfile --ignore-scripts
mkdir -p -- public/licenses/launcher-dependencies
find node_modules -type f \( -iname 'license' -o -iname 'license.*' -o -iname 'notice' -o -iname 'notice.*' \) \
  -exec cp --parents -t public/licenses/launcher-dependencies -- {} +
acdev check --platform linux
acdev build --out "$output/rocketchat"
test -x "$output/rocketchat/backend/node/bin/node"
test -s "$output/rocketchat/backend/meteor/main.js"
test -s "$output/rocketchat/web/dopame-window.mjs"

# The built output owns both copies. Free the staging copies before the extraction check.
test ! -L "$output/rocketchat/backend/meteor" && test ! -L "$output/rocketchat/backend/node"
rm -rf -- "$stage/meteor" "$stage/node"

cd -- "$output"
tar --sort=name --mtime='UTC 2026-12-03' --owner=0 --group=0 --numeric-owner -cf - rocketchat | \
  gzip -n > rocketchat-8.9.1-dopame.2.tar.gz
sha256sum rocketchat-8.9.1-dopame.2.tar.gz > SHA256SUMS.txt
sha256sum -c SHA256SUMS.txt


install_check="$output/install-check"
mkdir -- "$install_check"
tar -xzf "$output/rocketchat-8.9.1-dopame.2.tar.gz" -C "$install_check"
installed="$install_check/rocketchat"
test -s "$installed/backend/meteor/main.js"
test -x "$installed/backend/node/bin/node"
test -s "$installed/web/dopame-window.mjs"
node_lib="$installed/backend/node/lib"
[[ $("$node_lib/ld-linux-x86-64.so.2" --library-path "$node_lib" "$installed/backend/node/bin/node" --version) == v24.22.1 ]]
node --input-type=module - "$installed" <<'EOF'
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
const meteor = JSON.parse(readFileSync(join(root, 'backend/meteor/package.json'), 'utf-8'));
assert.equal(meteor.type, 'commonjs', 'The Meteor entry must keep its CommonJS package scope under Dopame’s ESM launcher.');
const browser = join(root, 'backend/meteor/programs/web.browser');
const manifest = JSON.parse(readFileSync(join(browser, 'program.json'), 'utf-8'));
const javascript = manifest.manifest.filter(entry => entry.type === 'js');
assert.ok(javascript.length && javascript.every(entry => statSync(join(browser, entry.path)).size > 0));
console.log(`Verified ${javascript.length} Meteor browser JavaScript resource(s) and the Dopame bridge in the extracted installation package.`);
EOF

bash "$project/scripts/check-packaged-native-runtime.sh" "$installed"
