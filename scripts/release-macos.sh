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

version=1.0.0
tauri_dir=apps/desktop/src-tauri
bundle="$tauri_dir/target/release/bundle"
app="$bundle/macos/HJM·CHAT.app"
plist="$app/Contents/Info.plist"
[[ $(node -p 'require("./apps/desktop/package.json").version') == "$version" ]] ||
  fail "桌面端 package.json 版本应为 $version"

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
  # Only log the origin. Never print credentials, query parameters or fragments.
  node -e '
    const url = URL.parse(process.env.HJM_SERVER_URL);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      console.warn("HJM_SERVER_URL 无效，运行时默认连接 https://chat.sunwell.best");
    } else {
      console.log("HJM_SERVER_URL 指定的自定义后端源 " + url.origin);
      console.warn("提示：HJM_SERVER_URL 在客户端运行时读取；如非 chat.sunwell.best 或回环地址，请确认 tauri.conf.json CSP 已放行。");
    }'
else
  echo "默认云端后端 https://chat.sunwell.best"
fi

# Sign the app before it enters the DMG. '-' selects local ad-hoc signing.
export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
if [[ $APPLE_SIGNING_IDENTITY == - ]]; then
  # Local builds must not submit an ad-hoc app using inherited Apple credentials.
  unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH
  echo "使用 ad-hoc 签名，仅供本机验收"
else
  echo "使用 APPLE_SIGNING_IDENTITY 指定的签名身份"
fi

marker=$(mktemp -t hjm-macos)
trap 'rm -f "$marker"' EXIT
# Tauri's non-interactive DMG mode avoids requiring Finder automation permission.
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
  if [[ $APPLE_SIGNING_IDENTITY == - ]]; then
    fail "本地 ad-hoc 签名未通过严格校验，请检查上方 codesign 诊断，不可分发此包"
  fi
  fail "指定身份的签名校验失败，不可分发此包"
fi
echo "  codesign 严格校验通过"

if [[ $targets == app,dmg ]]; then
  shopt -s nullglob
  images=("$bundle/dmg/HJM·CHAT_${version}_"*.dmg)
  [[ ${#images[@]} == 1 && -f "${images[0]}" && "${images[0]}" -nt "$marker" ]] ||
    fail "无法唯一定位本次构建的 $bundle/dmg/HJM·CHAT_${version}_*.dmg"
  echo "校验 ${images[0]}"
  hdiutil verify "${images[0]}"
  (
    cd "$bundle/dmg"
    shasum -a 256 "${images[0]##*/}" > SHA256SUMS.txt
    shasum -a 256 -c SHA256SUMS.txt
  )
  echo "校验清单 $bundle/dmg/SHA256SUMS.txt"
  cat "$bundle/dmg/SHA256SUMS.txt"
fi

echo "HJM·CHAT $version ($archs) 构建与本地校验完成 [$targets]"
