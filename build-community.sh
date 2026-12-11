#!/usr/bin/env bash
# Build the fixed Community entrypoint from a dedicated checkout.
set -euo pipefail

source_input=$(realpath "${1:?Rocket.Chat checkout or pinned GitHub source archive}")
output=$(realpath -m "${2:?new build evidence and output directory}")
project=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
commit=5db7b163cbe266ee580e7c5fbd2c4aaacf79e292

[[ $(id -u) -ne 0 ]] || { echo 'Use an ordinary Linux build user.' >&2; exit 2; }
[[ $(uname -m) == x86_64 ]]
[[ $(node --version) == v24.22.1 ]]
source "$project/scripts/require-acdev.sh"
require_acdev
if [[ ! -e "$output" ]]; then
  mkdir -m 700 -- "$output"
fi
[[ -d "$output" && -O "$output" ]]
export TMPDIR="$output/tmp"
mkdir -p -- "$TMPDIR"

exec > >(tee -a "$output/build.log") 2>&1
printf 'source=%s\n' "$commit"
acdev --version
node --version
source_stamp="$output/.rocketchat-pinned-source"
if [[ -f "$source_stamp" ]]; then
  [[ $(<"$source_stamp") == "$commit" ]]
else
  if [[ -d "$source_input" ]]; then
    [[ $(git -C "$source_input" rev-parse HEAD) == "$commit" ]]
    [[ -z $(git -C "$source_input" status --porcelain --untracked-files=no) ]]
    git -C "$source_input" archive --format=tar "$commit" | tar -xf - -C "$output"
  else
    echo "${ROCKETCHAT_SOURCE_SHA256:?Set the verified archive SHA-256}  $source_input" | sha256sum -c --strict
    root=$(tar -tzf "$source_input" | head -n1 || true)
    [[ "$root" == "Rocket.Chat-$commit/" || "$root" == "RocketChat-Rocket.Chat-${commit:0:7}/" ]]
    tar -xzf "$source_input" --strip-components=1 -C "$output"
  fi
  [[ $(cat "$output/apps/meteor/.meteor/release") == 'METEOR@3.5.2' ]]
  printf '%s\n' "$commit" > "$source_stamp"
fi
cd "$output"
yarn=(node .yarn/releases/yarn-4.18.0.cjs)
node_root=$(dirname -- "$(dirname -- "$(node -p 'process.execPath')")")
if [[ -s "$node_root/include/node/node.h" ]]; then
  export npm_config_nodedir="$node_root"
fi

apply_source_patch() {
  local source_patch=$1
  if patch -d "$output" -p1 --batch --forward --no-backup-if-mismatch --dry-run < "$source_patch"; then
    patch -d "$output" -p1 --batch --forward --no-backup-if-mismatch < "$source_patch"
  else
    patch -d "$output" -p1 --batch --reverse --dry-run < "$source_patch"
  fi
}

preserve_runtime() {
  if [[ -d runtime ]]; then
    local previous_runtime result
    previous_runtime=$(mktemp -d "$output/previous-runtime.XXXXXXXX")
    mv -- runtime "$previous_runtime/"
    for result in .rocketchat-meteor-complete .rocketchat-runtime-dependencies foss-bundle-inventory.json; do
      if [[ -e "$result" ]]; then mv -- "$result" "$previous_runtime/"; fi
    done
  fi
}

# Resolve the locked upstream graph in this build directory and preserve its cache for retries.
if [[ ! -f .rocketchat-yarn-installed ]]; then
  # Pinyin treats any npm_config_build_from_source value as a request to invoke Cargo.
  env -u npm_config_build_from_source -u BUILD_PINYIN_FROM_SOURCE \
    NO_PREBUILD=1 MONGOMS_DISABLE_POSTINSTALL=1 YARN_ENABLE_IMMUTABLE_INSTALLS=true \
    "${yarn[@]}" install --immutable
  deasync="$output/apps/meteor/node_modules/@kaciras/deasync"
  (cd "$deasync" && "$output/node_modules/.bin/node-gyp" rebuild --ensure)
  test -s "$deasync/build/Release/binding.node"
  touch .rocketchat-yarn-installed
fi

local_setup_patch="$project/patches/local-setup.patch"
local_setup_digest=$(sha256sum "$local_setup_patch" | cut -d' ' -f1)
if [[ ! -f .rocketchat-local-setup || $(<.rocketchat-local-setup) != "$local_setup_digest" ]]; then
  previous_patch=.rocketchat-local-setup.patch
  if [[ -f "$previous_patch" ]] && ! cmp -s "$previous_patch" "$local_setup_patch"; then
    patch -d "$output" -p1 --batch --reverse --no-backup-if-mismatch < "$previous_patch"
  fi
  apply_source_patch "$local_setup_patch"
  cp -- "$local_setup_patch" "$previous_patch"
  if [[ -f .rocketchat-packages-built ]]; then
    (cd "$output/packages/ui-client" && node "$output/node_modules/typescript/bin/tsc" -p tsconfig.build.json)
  fi
  preserve_runtime
  printf '%s\n' "$local_setup_digest" > .rocketchat-local-setup
fi

if [[ ! -f .rocketchat-packages-built ]]; then
  "${yarn[@]}" run build --filter='@rocket.chat/meteor^...'
  touch .rocketchat-packages-built
fi

mkdir -p -- "$output/excluded-upstream"
if [[ -d "$output/ee" ]]; then
  mv -- "$output/ee" "$output/excluded-upstream/workspaces"
fi
if [[ -d "$output/apps/meteor/ee" ]]; then
  mv -- "$output/apps/meteor/ee" "$output/excluded-upstream/meteor-ee"
fi
if [[ -d "$output/apps/meteor/server/services/media-call" ]]; then
  mv -- "$output/apps/meteor/server/services/media-call" "$output/excluded-upstream/premium-media-call-adapter"
fi
if [[ -f "$output/apps/meteor/startRocketChatFOSS.ts" ]]; then
  if [[ ! -f "$output/excluded-upstream/startRocketChat.ts" ]]; then
    mv -- "$output/apps/meteor/startRocketChat.ts" "$output/excluded-upstream/startRocketChat.ts"
  fi
  mv -- "$output/apps/meteor/startRocketChatFOSS.ts" "$output/apps/meteor/startRocketChat.ts"
fi

for source_patch in "$project/patches/foss-main.patch" "$project/patches/foss-services.patch" \
  "$project/patches/foss-version.patch" "$project/patches/channel-header.patch" "$project/patches/named-files.patch"; do
  apply_source_patch "$source_patch"
done
node "$project/scripts/apply-foss-boundaries.mjs" "$output/apps/meteor"
cp -- "$project/patches/DopameOpenChannelButton.tsx" "$output/apps/meteor/client/views/room/Header/"
cp -- "$project/patches/useDownloadsUploadAction.ts" \
  "$output/apps/meteor/client/views/room/composer/messageBox/MessageBoxActionsToolbar/hooks/"
downloads_digest=$(cat "$project/patches/named-files.patch" "$project/patches/useDownloadsUploadAction.ts" | sha256sum | cut -d' ' -f1)
if [[ ! -f .rocketchat-downloads-ui || $(<.rocketchat-downloads-ui) != "$downloads_digest" ]]; then
  preserve_runtime
  printf '%s\n' "$downloads_digest" > .rocketchat-downloads-ui
fi
client_license_digest=$(sha256sum "$project/patches/foss-client-license-limits.ts" | cut -d' ' -f1)
if [[ ! -f .rocketchat-client-license || $(<.rocketchat-client-license) != "$client_license_digest" ]]; then
  preserve_runtime
  printf '%s\n' "$client_license_digest" > .rocketchat-client-license
fi
cd "$output/apps/meteor"
meteor --version
if [[ ! -s "$output/.rocketchat-meteor-complete" ]]; then
  DOPAME_ROCKETCHAT_PINNED_SOURCE="$project/UPSTREAM.json" DOPAME_ROCKETCHAT_FOSS_BUILD=1 \
    METEOR_PROFILE=1000 METEOR_DEBUG_BUILD=1 METEOR_DISABLE_OPTIMISTIC_CACHING=1 \
    meteor build --verbose --server-only --directory "$output/runtime"
  test -s "$output/runtime/bundle/main.js"
  printf '%s\n' "$commit" > "$output/.rocketchat-meteor-complete"
fi
test -s "$output/runtime/bundle/main.js"
server="$output/runtime/bundle/programs/server"
if [[ ! -f "$output/.rocketchat-runtime-dependencies" ]]; then
  # Install Meteor's server runtime dependencies as the pinned upstream Debian image does.
  node --input-type=module - "$server" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2];
const origin = 'https://github.com/meteor/node-source-map-support/tarball/81bce1f99625e62af73338f63afcf2b44c6cfa5e';
const codeload = 'https://codeload.github.com/meteor/node-source-map-support/legacy.tar.gz/81bce1f99625e62af73338f63afcf2b44c6cfa5e';
const expected = 'sha512-YrHW+tKbp/NJYmm4Zs7AVIMfLWp3LKpgBrPr9RlacdtV0w+vahBwDrz8wQB4vSDPKz5SsI64ad94JnK3h/v4yA==';
const lock = JSON.parse(readFileSync(join(root, 'npm-shrinkwrap.json'), 'utf-8'));
assert.equal(lock.packages['node_modules/source-map-support'].integrity, expected);
for (const name of ['package.json', 'npm-shrinkwrap.json']) {
  const path = join(root, name);
  const contents = readFileSync(path, 'utf-8');
  assert.ok(contents.includes(origin) || contents.includes(codeload), `${name} does not specify the pinned Meteor dependency`);
  const revised = contents.replaceAll(origin, codeload);
  if (revised !== contents) {
    writeFileSync(`${path}.part`, revised);
    renameSync(`${path}.part`, path);
  }
}
JS
  (cd "$server" && npm install --omit=dev --no-audit --no-fund --prefer-offline)
  isolated_vm="$server/npm/node_modules/isolated-vm"
  if [[ -f "$isolated_vm/package.json" ]]; then
    (cd "$isolated_vm" && npm_config_build_from_source=true npm install --omit=dev --no-audit --no-fund --prefer-offline)
  fi
  touch "$output/.rocketchat-runtime-dependencies"
fi
node "$project/scripts/check-foss-bundle.mjs" "$output/excluded-upstream" "$output/runtime/bundle" \
  | tee "$output/foss-bundle-inventory.json"
echo 'Meteor bundle compiled. Confirm the runtime licenses and launch against the local MongoDB replica set.'

