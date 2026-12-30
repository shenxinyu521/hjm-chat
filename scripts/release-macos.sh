#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"

fail() {
  printf '错误  %s\n' "$*" >&2
  exit 1
}

skip_tests=false
targets=app,dmg
for arg in "$@"; do
  case "$arg" in
    --skip-tests) skip_tests=true ;;
    --no-dmg) targets=app ;;
    -h|--help) echo "用法  $0 [--skip-tests] [--no-dmg]"; exit 0 ;;
    *) fail "未知参数 ${arg}，请使用 --help 查看用法" ;;
  esac
done

cd "$(dirname "${BASH_SOURCE[0]}")/.."
for tool in node pnpm cargo go hdiutil shasum lipo codesign /usr/libexec/PlistBuddy; do
  command -v "$tool" >/dev/null || fail "找不到 ${tool}，请检查 macOS 构建环境"
done

tauri_dir=apps/desktop/src-tauri
version=$(node -p 'require("./apps/desktop/package.json").version')
tauri_version=$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')
cargo_version=$(awk -F'"' '/^version *= *"/{print $2; exit}' "$tauri_dir/Cargo.toml")
[[ -n "$version" ]] || fail "无法读取 apps/desktop/package.json 版本号"
[[ "$tauri_version" == "$version" ]] || fail "tauri.conf.json 版本 ($tauri_version) 与 package.json ($version) 不一致"
[[ "$cargo_version" == "$version" ]] || fail "Cargo.toml 版本 ($cargo_version) 与 package.json ($version) 不一致"

bundle="$tauri_dir/target/release/bundle"
app="$bundle/macos/HJM·CHAT.app"
plist="$app/Contents/Info.plist"
release_origin="${HJM_RELEASE_ORIGIN:-https://chat.sunwell.best}"
release_origin="${release_origin%/}"

echo "目标发布版本 v${version}（下载与更新源：${release_origin}/releases/）"

node scripts/build-changelog.mjs --check || fail "CHANGELOG.md 与内置 changelog.json 不同步，请先运行 node scripts/build-changelog.mjs"
release_notes=$(node scripts/build-changelog.mjs --notes "$version") || fail "CHANGELOG.md 缺少版本 ${version} 的更新日志"

if [[ $skip_tests == false ]]; then
  echo "运行 Go、TypeScript 工作区和 Rust 全量验收"
  (
    cd apps/server
    unset DATABASE_URL
    export TEST_DATABASE_URL="${TEST_DATABASE_URL:-postgres://nice@localhost:5432/hjm_chat_test?sslmode=disable}"
    go vet ./...
    go test -race ./...
    go build -o /dev/null ./cmd/server
  )
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm build
  cargo check --manifest-path "$tauri_dir/Cargo.toml"
  cargo test --manifest-path "$tauri_dir/Cargo.toml"
else
  echo "已跳过前置测试，构建桌面端所需的共享协议包"
  pnpm --filter @hjm/protocol build
fi

if [[ -n ${HJM_SERVER_URL:-} ]]; then
  node -e '
    const url = URL.parse(process.env.HJM_SERVER_URL);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      console.warn("HJM_SERVER_URL 无效，运行时默认连接 https://chat.sunwell.best");
    } else {
      console.log("HJM_SERVER_URL 指定的自定义后端源 " + url.origin);
    }'
else
  echo "默认云端后端 https://chat.sunwell.best"
fi

# Tauri Updater Ed25519 signing key (strictly local, never committed to git).
if [[ -z ${TAURI_SIGNING_PRIVATE_KEY:-} ]]; then
  key_path="${HJM_UPDATER_KEY_PATH:-$HOME/.tauri/hjm-chat.key}"
  if [[ -f "$key_path" ]]; then
    TAURI_SIGNING_PRIVATE_KEY=$(cat "$key_path")
    export TAURI_SIGNING_PRIVATE_KEY
    export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}"
    echo "已加载本地 Ed25519 在线更新签名私钥（${key_path}）"
  else
    fail "未找到在线更新签名私钥 ${key_path}，且未设置 TAURI_SIGNING_PRIVATE_KEY"
  fi
fi

# Sign the app before it enters the DMG. '-' selects local ad-hoc signing.
export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
if [[ $APPLE_SIGNING_IDENTITY == - ]]; then
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH
  echo "使用 ad-hoc 签名（在线更新使用 Ed25519 独立验签）"
else
  echo "使用 APPLE_SIGNING_IDENTITY 指定的签名身份"
fi

marker=$(mktemp -t hjm-macos)
trap 'rm -f "$marker"' EXIT
CI="${CI:-true}" pnpm --filter @hjm/desktop tauri build --bundles "$targets"

[[ -f "$plist" && "$plist" -nt "$marker" ]] || fail "未找到本次构建的 $plist"
read_plist() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$plist"
}

check_plist() {
  local actual
  actual=$(read_plist "$1") || fail "Info.plist 缺少 $1"
  [[ "$actual" == "$2" ]] || fail "$1 应为 ${2}，实际为 $actual"
  printf '  %s = %s\n' "$1" "$actual"
}

echo "校验 $app"
check_plist CFBundleShortVersionString "$version"
check_plist CFBundleIdentifier com.hjmchat.desktop
check_plist LSMinimumSystemVersion 13.0
check_plist LSApplicationCategoryType public.app-category.social-networking
check_plist NSUserNotificationAlertStyle alert
network_usage=$(read_plist NSLocalNetworkUsageDescription) || fail "缺少本地网络用途说明"
[[ -n "$network_usage" ]] || fail "本地网络用途说明为空"

executable=$(read_plist CFBundleExecutable)
archs=$(lipo -archs "$app/Contents/MacOS/$executable")
host_arch=$(uname -m)
[[ " $archs " == *" $host_arch "* ]] || fail "二进制架构 $archs 不包含本机架构 $host_arch"
echo "  $executable 架构 $archs"
if ! codesign --verify --deep --strict "$app"; then
  fail "签名未通过严格校验，请检查上方 codesign 诊断，不可分发此包"
fi
echo "  codesign 严格校验通过"

# Locate Tauri updater tarball & signature.
updater_tar="$bundle/macos/HJM·CHAT.app.tar.gz"
updater_sig="$bundle/macos/HJM·CHAT.app.tar.gz.sig"
[[ -f "$updater_tar" && "$updater_tar" -nt "$marker" ]] || fail "未生成在线更新包 $updater_tar"
[[ -f "$updater_sig" && "$updater_sig" -nt "$marker" ]] || fail "未生成在线更新签名 $updater_sig"

if [[ $targets == app,dmg ]]; then
  shopt -s nullglob
  images=("$bundle/dmg/HJM·CHAT_${version}_"*.dmg)
  [[ ${#images[@]} == 1 && -f "${images[0]}" && "${images[0]}" -nt "$marker" ]] ||
    fail "无法唯一定位本次构建的 $bundle/dmg/HJM·CHAT_${version}_*.dmg"
  dmg_src="${images[0]}"
  echo "校验 ${dmg_src}"
  hdiutil verify "$dmg_src"

  # Stage clean ASCII-named release artifacts for GitHub Releases & /releases/.
  stage_dir="dist-release/v${version}"
  rm -rf "$stage_dir"
  mkdir -p "$stage_dir"

  dmg_name="HJM-CHAT_${version}_aarch64.dmg"
  tar_name="HJM-CHAT_${version}_aarch64.app.tar.gz"
  sig_name="${tar_name}.sig"

  cp "$dmg_src" "$stage_dir/$dmg_name"
  cp "$updater_tar" "$stage_dir/$tar_name"
  cp "$updater_sig" "$stage_dir/$sig_name"

  (
    cd "$stage_dir"
    shasum -a 256 "$dmg_name" "$tar_name" > SHA256SUMS.txt
    shasum -a 256 -c SHA256SUMS.txt
  )

  # Keep bundle/dmg/SHA256SUMS.txt updated as well.
  (
    cd "$bundle/dmg"
    shasum -a 256 "${dmg_src##*/}" > SHA256SUMS.txt
    shasum -a 256 -c SHA256SUMS.txt
  )

  node scripts/build-changelog.mjs --out "$stage_dir/changelog.json"

  pub_date=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  dmg_sha=$(awk -v f="$dmg_name" '$2 == f { print $1 }' "$stage_dir/SHA256SUMS.txt")
  dmg_size=$(stat -f%z "$stage_dir/$dmg_name")
  tar_size=$(stat -f%z "$stage_dir/$tar_name")
  sig_content=$(tr -d '\r\n' < "$stage_dir/$sig_name")

  VERSION="$version" \
  PUB_DATE="$pub_date" \
  NOTES="$release_notes" \
  RELEASE_ORIGIN="$release_origin" \
  DMG_NAME="$dmg_name" \
  DMG_SHA="$dmg_sha" \
  DMG_SIZE="$dmg_size" \
  TAR_NAME="$tar_name" \
  TAR_SIZE="$tar_size" \
  SIG_CONTENT="$sig_content" \
  STAGE_DIR="$stage_dir" \
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const v = process.env.VERSION;
    const origin = process.env.RELEASE_ORIGIN;
    const latest = {
      version: v,
      notes: process.env.NOTES,
      pub_date: process.env.PUB_DATE,
      platforms: {
        "darwin-aarch64": {
          signature: process.env.SIG_CONTENT,
          url: `${origin}/releases/v${v}/${process.env.TAR_NAME}`,
        },
      },
    };
    const manifest = {
      version: v,
      pub_date: process.env.PUB_DATE,
      min_macos: "13.0",
      notes: process.env.NOTES,
      dmg: {
        filename: process.env.DMG_NAME,
        url: `/releases/v${v}/${process.env.DMG_NAME}`,
        size_bytes: Number(process.env.DMG_SIZE),
        sha256: process.env.DMG_SHA,
      },
      checksums_url: `/releases/v${v}/SHA256SUMS.txt`,
      updater: {
        filename: process.env.TAR_NAME,
        url: `/releases/v${v}/${process.env.TAR_NAME}`,
        size_bytes: Number(process.env.TAR_SIZE),
      },
    };
    fs.writeFileSync(path.join(process.env.STAGE_DIR, "latest.json"), JSON.stringify(latest, null, 2) + "\n");
    fs.writeFileSync(path.join(process.env.STAGE_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  '

  echo "已生成标准化发布目录 ${stage_dir}："
  ls -lh "$stage_dir"
fi

echo "HJM·CHAT ${version} (${archs}) 构建、签名与校验完成 [${targets}]"
