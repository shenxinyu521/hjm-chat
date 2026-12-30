#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"

cd "$(dirname "${BASH_SOURCE[0]}")/.."

version="${1:-$(node -p 'require("./apps/desktop/package.json").version')}"
version="${version#v}"
tag="v${version}"
stage_dir="dist-release/${tag}"

[[ -d "$stage_dir" ]] || {
  printf '错误  未找到 %s，请先运行 ./scripts/release-macos.sh\n' "$stage_dir" >&2
  exit 1
}

(
  cd "$stage_dir"
  shasum -a 256 -c SHA256SUMS.txt
)

notes_file=$(mktemp -t hjm-notes)
trap 'rm -f "$notes_file"' EXIT
node scripts/build-changelog.mjs --notes "$version" > "$notes_file"

assets=(
  "$stage_dir/HJM-CHAT_${version}_aarch64.dmg"
  "$stage_dir/HJM-CHAT_${version}_aarch64.app.tar.gz"
  "$stage_dir/HJM-CHAT_${version}_aarch64.app.tar.gz.sig"
  "$stage_dir/SHA256SUMS.txt"
  "$stage_dir/latest.json"
  "$stage_dir/manifest.json"
  "$stage_dir/changelog.json"
)

for file in "${assets[@]}"; do
  [[ -f "$file" ]] || { printf '错误  缺少发布产物 %s\n' "$file" >&2; exit 1; }
done

if gh release view "$tag" >/dev/null 2>&1; then
  echo "更新已有 GitHub Release ${tag}..."
  gh release edit "$tag" --title "HJM·CHAT ${tag}" --notes-file "$notes_file"
  gh release upload "$tag" "${assets[@]}" --clobber
else
  echo "创建 GitHub Release ${tag}..."
  gh release create "$tag" "${assets[@]}" --title "HJM·CHAT ${tag}" --notes-file "$notes_file"
fi

if [[ -n ${HJM_DEPLOY_HOST:-} ]]; then
  remote_dir="${HJM_DEPLOY_RELEASES_DIR:-/opt/hjm-chat/deploy/releases}"
  echo "正在通过 rsync 同步发布产物到 ${HJM_DEPLOY_HOST}:${remote_dir}..."
  ssh "$HJM_DEPLOY_HOST" "mkdir -p '${remote_dir}/${tag}'"
  rsync -avz \
    "$stage_dir/HJM-CHAT_${version}_aarch64.dmg" \
    "$stage_dir/HJM-CHAT_${version}_aarch64.app.tar.gz" \
    "$stage_dir/HJM-CHAT_${version}_aarch64.app.tar.gz.sig" \
    "$stage_dir/SHA256SUMS.txt" \
    "${HJM_DEPLOY_HOST}:${remote_dir}/${tag}/"
  rsync -avz \
    "$stage_dir/latest.json" \
    "$stage_dir/manifest.json" \
    "$stage_dir/changelog.json" \
    "${HJM_DEPLOY_HOST}:${remote_dir}/"
  echo "落地机同步完成！"
else
  echo ""
  echo "GitHub Release ${tag} 已发布！在海外落地机执行以下一行即可同步到 https://chat.sunwell.best/releases/："
  echo "  cd /opt/hjm-chat && git pull && ./deploy/sync-release.sh ${tag}"
fi
