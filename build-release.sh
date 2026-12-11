#!/usr/bin/env bash
set -euo pipefail

project=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
work=$(realpath -m "${1:?Build work directory on a Linux filesystem}")
inputs="$work/inputs"
tools="$work/tools"
[[ $(id -u) != 0 && $(uname -m) == x86_64 ]]
source "$project/scripts/require-acdev.sh"
require_acdev
[[ $(bun --version) == 1.4.5 ]]
mkdir -p -- "$inputs" "$work/temp"

retrieve() {
  local url=$1 digest=$2 file=$3
  if [[ ! -f "$file" ]]; then
    curl -fSsL --retry 3 --connect-timeout 15 --max-time 600 --output "$file.part" "$url"
    printf '%s  %s\n' "$digest" "$file.part" | sha256sum -c --strict
    mv -- "$file.part" "$file"
  else
    printf '%s  %s\n' "$digest" "$file" | sha256sum -c --strict
  fi
}

source_commit=5db7b163cbe266ee580e7c5fbd2c4aaacf79e292
source_archive="$inputs/Rocket.Chat-$source_commit-legacy.tar.gz"
node_archive="$inputs/node-v24.22.1-linux-x64.tar.xz"
meteor_archive="$inputs/meteor-bootstrap-3.5.2-linux-x64.tar.gz"
export ROCKETCHAT_SOURCE_SHA256=c1481ab1768feaa508cbaaf5a35479e3599baefad9e76015dbf3b113f63b37a5
retrieve "https://codeload.github.com/RocketChat/Rocket.Chat/legacy.tar.gz/$source_commit" "$ROCKETCHAT_SOURCE_SHA256" "$source_archive"
retrieve 'https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz' \
  '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6' "$node_archive"
retrieve 'https://static.meteor.com/packages-bootstrap/3.5.2/meteor-bootstrap-os.linux.x86_64.tar.gz' \
  'e18c1c1eb1660fd054d9e6de4871edf8b0cc5d35b50e7147b3c8f54a5b489c08' "$meteor_archive"

if [[ ! -d "$tools" ]]; then
  stage=$(mktemp -d "$work/tools-stage.XXXXXXXX")
  tar -xJf "$node_archive" -C "$stage"
  tar -xzf "$meteor_archive" -C "$stage"
  test -x "$stage/.meteor/meteor"
  mv -- "$stage" "$tools"
fi
export METEOR_WAREHOUSE_DIR="$tools/.meteor"
export METEOR_OFFLINE_CATALOG=1
export PATH="$tools/node-v24.22.1-linux-x64/bin:$METEOR_WAREHOUSE_DIR:$PATH"
export TMPDIR="$work/temp"
python3 -B "$project/scripts/seed-meteor-packages.py" "$METEOR_WAREHOUSE_DIR" \
  "$project/scripts/meteor-packages.json" --download-dir "$inputs/meteor-packages"
[[ $(meteor --release 3.5.2 --version) == *'Meteor 3.5.2'* ]]
bash "$project/build-community.sh" "$source_archive" "$work/community"
bash "$project/build-package.sh" "$work/community/runtime/bundle" "$node_archive" "$work/delivery"
