#!/bin/bash
set -euo pipefail

DATA_DIR="${BRAID_HUB_DATA:-/data}"
PORT="${BRAID_HUB_PORT:-4300}"
URL="${BRAID_HUB_URL:-https://braid.buildwithfriends.dev}"
PERSON="${BRAID_HUB_PERSON:-Braid}"
CONFIG_PATH="${DATA_DIR}/hub.json"
REPOS_DIR="${DATA_DIR}/repos"

mkdir -p "${DATA_DIR}/state" "${REPOS_DIR}"

# The public GitHub repos to show, separated by commas (e.g. "anomalyco/opencode,anomalyco/blood"). The hub keeps them fresh.
REPOS_JSON="[]"
if [ -n "${BRAID_PUBLIC_REPOS:-}" ]; then
  ITEMS=""
  IFS=',' read -ra LIST <<< "${BRAID_PUBLIC_REPOS}"
  for entry in "${LIST[@]}"; do
    slug="$(echo "$entry" | xargs)"
    [ -z "$slug" ] && continue
    name="${slug##*/}"
    git_dir="${REPOS_DIR}/${name}.git"
    if [ ! -d "${git_dir}" ]; then
      git clone --bare --single-branch "https://github.com/${slug}.git" "${git_dir}" 2>&1 || continue
    fi
    # Who wrote a line is only known with the whole history.
    if [ -f "${git_dir}/shallow" ]; then git --git-dir="${git_dir}" fetch --quiet --no-tags --unshallow origin 2>&1 || true; fi
    train="${REPOS_DIR}/${name}.train.json"
    printf '{"trunk":"%s"}\n' "$(git --git-dir="${git_dir}" symbolic-ref --short HEAD)" > "${train}"
    item="{\"name\":\"${name}\",\"shared\":\"${slug}\",\"git\":\"${git_dir}\",\"train\":\"${train}\",\"fetch\":30}"
    if [ -z "${ITEMS}" ]; then ITEMS="${item}"; else ITEMS="${ITEMS},${item}"; fi
  done
  REPOS_JSON="[${ITEMS}]"
fi

cat > "${CONFIG_PATH}" <<EOF
{
  "person": "${PERSON}",
  "url": "${URL}",
  "port": ${PORT},
  "data": "${DATA_DIR}/state",
  "repos": ${REPOS_JSON}
}
EOF

exec /usr/local/bin/braid-hub --config "${CONFIG_PATH}" --web /opt/braid-hub/web serve
