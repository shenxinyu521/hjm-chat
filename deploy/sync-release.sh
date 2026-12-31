#!/bin/bash
set -euo pipefail

# 在海外落地机从 GitHub Releases 拉取指定版本全部架构产物，校验 SHA-256 后原子切换 /releases/ 清单。
# 用法：./deploy/sync-release.sh [v1.1.1]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="${HJM_GITHUB_REPO:-shenxinyu521/hjm-chat}"
RELEASES_DIR="${HJM_RELEASES_DIR:-${SCRIPT_DIR}/releases}"
TAG="${1:-}"

if [[ -z "$TAG" ]]; then
  TAG=$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  [[ -n "$TAG" ]] || { echo "错误：无法自动解析最新 Release 标签，请手动传入版本号（例如 ./deploy/sync-release.sh v1.1.1）" >&2; exit 1; }
fi

VERSION="${TAG#v}"
TAG="v${VERSION}"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
STAGE_DIR="${RELEASES_DIR}/.staging-${VERSION}-$$"

trap 'rm -rf "$STAGE_DIR"' EXIT
mkdir -p "$STAGE_DIR" "$RELEASES_DIR"

echo "正在从 ${BASE_URL} 拉取 ${TAG} 元数据与校验清单..."
for meta in "SHA256SUMS.txt" "latest.json" "manifest.json" "changelog.json"; do
  echo "  ↓ ${meta}"
  curl -fsSL --retry 3 --connect-timeout 15 -o "${STAGE_DIR}/${meta}" "${BASE_URL}/${meta}"
done

versioned_files=("SHA256SUMS.txt")
while read -r _sha filename; do
  [[ -n "$filename" ]] || continue
  # Guard against path traversal in remote manifest filenames.
  [[ "$filename" != */* && "$filename" != .* ]] || { echo "错误：非法产物文件名 ${filename}" >&2; exit 1; }
  echo "  ↓ ${filename}"
  curl -fsSL --retry 3 --connect-timeout 15 -o "${STAGE_DIR}/${filename}" "${BASE_URL}/${filename}"
  versioned_files+=("$filename")
  if [[ "$filename" == *.tar.gz ]]; then
    sig_file="${filename}.sig"
    echo "  ↓ ${sig_file}"
    curl -fsSL --retry 3 --connect-timeout 15 -o "${STAGE_DIR}/${sig_file}" "${BASE_URL}/${sig_file}"
    versioned_files+=("$sig_file")
  fi
done < "${STAGE_DIR}/SHA256SUMS.txt"

echo "校验 SHA-256 完整性..."
(
  cd "$STAGE_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c SHA256SUMS.txt
  else
    shasum -a 256 -c SHA256SUMS.txt
  fi
)

mkdir -p "${RELEASES_DIR}/${TAG}"
for file in "${versioned_files[@]}"; do
  mv -f "${STAGE_DIR}/${file}" "${RELEASES_DIR}/${TAG}/${file}"
done

# 原子替换根目录元数据 JSON，保证线上客户端不会读到半写入文件
for meta in "latest.json" "manifest.json" "changelog.json"; do
  mv -f "${STAGE_DIR}/${meta}" "${RELEASES_DIR}/${meta}"
done

chmod -R a+rX "${RELEASES_DIR}"

echo "已将 ${TAG} 全部架构产物同步至 ${RELEASES_DIR}"
if curl -fsS --max-time 5 "http://${WG_BIND_IP:-10.68.0.2}:${HTTP_PORT:-18790}/releases/latest.json" >/dev/null 2>&1; then
  echo "网关验证通过：/releases/latest.json 已生效"
fi
