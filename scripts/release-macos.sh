#!/bin/bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/opt/homebrew/opt/postgresql@16/bin:$HOME/.cargo/bin:$HOME/go/bin:$PATH"

fail() {
  printf '错误  %s\n' "$*" >&2
  exit 1
}

skip_tests=false
targets=app,dmg
arch_mode=all
for arg in "$@"; do
  case "$arg" in
    --skip-tests) skip_tests=true ;;
    --no-dmg) targets=app ;;
    --arch=arm64|--arch=aarch64) arch_mode=aarch64 ;;
    --arch=x64|--arch=x86_64) arch_mode=x86_64 ;;
    --arch=all) arch_mode=all ;;
    -h|--help) echo "用法  $0 [--skip-tests] [--no-dmg] [--arch=all|aarch64|x86_64]"; exit 0 ;;
    *) fail "未知参数 ${arg}，请使用 --help 查看用法" ;;
  esac
done

case "$arch_mode" in
  all) rust_targets=(aarch64-apple-darwin x86_64-apple-darwin) ;;
  aarch64) rust_targets=(aarch64-apple-darwin) ;;
  x86_64) rust_targets=(x86_64-apple-darwin) ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."
for tool in node pnpm cargo rustup go hdiutil shasum lipo codesign /usr/libexec/PlistBuddy; do
  command -v "$tool" >/dev/null || fail "找不到 ${tool}，请检查 macOS 构建环境"
done

installed_targets=$(rustup target list --installed)
for triple in "${rust_targets[@]}"; do
  grep -qx "$triple" <<< "$installed_targets" || fail "缺少 Rust 目标 ${triple}，请先运行: rustup target add ${triple}"
done

tauri_dir=apps/desktop/src-tauri
version=$(node -p 'require("./apps/desktop/package.json").version')
tauri_version=$(node -p 'require("./apps/desktop/src-tauri/tauri.conf.json").version')
cargo_version=$(awk -F'"' '/^version *= *"/{print $2; exit}' "$tauri_dir/Cargo.toml")
[[ -n "$version" ]] || fail "无法读取 apps/desktop/package.json 版本号"
[[ "$tauri_version" == "$version" ]] || fail "tauri.conf.json 版本 ($tauri_version) 与 package.json ($version) 不一致"
[[ "$cargo_version" == "$version" ]] || fail "Cargo.toml 版本 ($cargo_version) 与 package.json ($version) 不一致"

release_origin="${HJM_RELEASE_ORIGIN:-https://chat.sunwell.best}"
release_origin="${release_origin%/}"

echo "目标发布版本 v${version} · 架构 [${rust_targets[*]}]（下载与更新源：${release_origin}/releases/）"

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
  for triple in "${rust_targets[@]}"; do
    if [[ "$triple" != "aarch64-apple-darwin" ]]; then
      cargo check --target "$triple" --manifest-path "$tauri_dir/Cargo.toml"
    fi
  done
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

stage_dir="dist-release/v${version}"
if [[ $targets == app,dmg ]]; then
  rm -rf "$stage_dir"
  mkdir -p "$stage_dir"
fi

read_plist() {
  /usr/libexec/PlistBuddy -c "Print :$2" "$1"
}

check_plist() {
  local plist_file=$1 key=$2 expected=$3 actual
  actual=$(read_plist "$plist_file" "$key") || fail "Info.plist 缺少 $key"
  [[ "$actual" == "$expected" ]] || fail "$key 应为 ${expected}，实际为 $actual"
  printf '  %s = %s\n' "$key" "$actual"
}

sum_files=()
built_meta_lines=()

for triple in "${rust_targets[@]}"; do
  case "$triple" in
    aarch64-apple-darwin)
      short_arch="aarch64"
      lipo_arch="arm64"
      dmg_glob="HJM·CHAT_${version}_aarch64.dmg"
      tauri_platform="darwin-aarch64"
      manifest_key="darwin_aarch64"
      label="Apple Silicon (M1–M4)"
      ;;
    x86_64-apple-darwin)
      short_arch="x64"
      lipo_arch="x86_64"
      dmg_glob="HJM·CHAT_${version}_x64.dmg"
      tauri_platform="darwin-x86_64"
      manifest_key="darwin_x86_64"
      label="Intel (x86_64)"
      ;;
    *) fail "不支持的构建目标 ${triple}" ;;
  esac

  echo "=== 构建 ${triple} (${label}) ==="
  CI="${CI:-true}" pnpm --filter @hjm/desktop tauri build --target "$triple" --bundles "$targets"

  bundle="$tauri_dir/target/${triple}/release/bundle"
  app="$bundle/macos/HJM·CHAT.app"
  plist="$app/Contents/Info.plist"
  [[ -f "$plist" && "$plist" -nt "$marker" ]] || fail "未找到本次构建的 $plist"

  echo "校验 $app (${lipo_arch})"
  check_plist "$plist" CFBundleShortVersionString "$version"
  check_plist "$plist" CFBundleIdentifier com.hjmchat.desktop
  check_plist "$plist" LSMinimumSystemVersion 13.0
  check_plist "$plist" LSApplicationCategoryType public.app-category.social-networking
  check_plist "$plist" NSUserNotificationAlertStyle alert
  network_usage=$(read_plist "$plist" NSLocalNetworkUsageDescription) || fail "缺少本地网络用途说明"
  [[ -n "$network_usage" ]] || fail "本地网络用途说明为空"

  executable=$(read_plist "$plist" CFBundleExecutable)
  archs=$(lipo -archs "$app/Contents/MacOS/$executable")
  [[ " $archs " == *" $lipo_arch "* ]] || fail "二进制架构 $archs 不包含预期架构 $lipo_arch"
  echo "  $executable 架构 $archs"
  codesign --verify --deep --strict "$app" || fail "签名未通过严格校验，不可分发此包"
  echo "  codesign 严格校验通过"

  updater_tar="$bundle/macos/HJM·CHAT.app.tar.gz"
  updater_sig="$bundle/macos/HJM·CHAT.app.tar.gz.sig"
  [[ -f "$updater_tar" && "$updater_tar" -nt "$marker" ]] || fail "未生成在线更新包 $updater_tar"
  [[ -f "$updater_sig" && "$updater_sig" -nt "$marker" ]] || fail "未生成在线更新签名 $updater_sig"

  if [[ $targets == app,dmg ]]; then
    dmg_src="$bundle/dmg/${dmg_glob}"
    [[ -f "$dmg_src" && "$dmg_src" -nt "$marker" ]] || fail "未找到本次构建的 $dmg_src"
    echo "校验 ${dmg_src}"
    hdiutil verify "$dmg_src"

    dmg_name="HJM-CHAT_${version}_${short_arch}.dmg"
    tar_name="HJM-CHAT_${version}_${short_arch}.app.tar.gz"
    sig_name="${tar_name}.sig"

    cp "$dmg_src" "$stage_dir/$dmg_name"
    cp "$updater_tar" "$stage_dir/$tar_name"
    cp "$updater_sig" "$stage_dir/$sig_name"

    (
      cd "$bundle/dmg"
      shasum -a 256 "${dmg_src##*/}" > SHA256SUMS.txt
      shasum -a 256 -c SHA256SUMS.txt
    )

    sum_files+=("$dmg_name" "$tar_name")
    built_meta_lines+=("${tauri_platform}|${manifest_key}|${short_arch}|${label}|${dmg_name}|${tar_name}|${sig_name}")
  fi
done

if [[ $targets == app,dmg ]]; then
  (
    cd "$stage_dir"
    shasum -a 256 "${sum_files[@]}" > SHA256SUMS.txt
    shasum -a 256 -c SHA256SUMS.txt
  )

  node scripts/build-changelog.mjs --out "$stage_dir/changelog.json"

  pub_date=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
  META_LINES=$(printf '%s\n' "${built_meta_lines[@]}") \
  VERSION="$version" \
  PUB_DATE="$pub_date" \
  NOTES="$release_notes" \
  RELEASE_ORIGIN="$release_origin" \
  STAGE_DIR="$stage_dir" \
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const stageDir = process.env.STAGE_DIR;
    const v = process.env.VERSION;
    const origin = process.env.RELEASE_ORIGIN;
    const sumsRaw = fs.readFileSync(path.join(stageDir, "SHA256SUMS.txt"), "utf8");
    const sums = new Map();
    for (const line of sumsRaw.trim().split("\n")) {
      const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line.trim());
      if (m) sums.set(m[2], m[1]);
    }
    const platforms = {};
    const downloads = {};
    const updater = {};
    let primaryDmg = null;

    for (const raw of process.env.META_LINES.trim().split("\n")) {
      if (!raw) continue;
      const [tauriPlatform, manifestKey, shortArch, label, dmgName, tarName, sigName] = raw.split("|");
      const sigContent = fs.readFileSync(path.join(stageDir, sigName), "utf8").replace(/[\r\n]/g, "");
      const dmgSize = fs.statSync(path.join(stageDir, dmgName)).size;
      const tarSize = fs.statSync(path.join(stageDir, tarName)).size;
      const dmgSha = sums.get(dmgName);

      platforms[tauriPlatform] = {
        signature: sigContent,
        url: `${origin}/releases/v${v}/${tarName}`,
      };
      const entry = {
        arch: shortArch,
        label,
        filename: dmgName,
        url: `/releases/v${v}/${dmgName}`,
        size_bytes: dmgSize,
        sha256: dmgSha,
      };
      downloads[manifestKey] = entry;
      if (!primaryDmg || manifestKey === "darwin_aarch64") {
        primaryDmg = {
          filename: entry.filename,
          url: entry.url,
          size_bytes: entry.size_bytes,
          sha256: entry.sha256,
        };
      }
      updater[manifestKey] = {
        filename: tarName,
        url: `/releases/v${v}/${tarName}`,
        size_bytes: tarSize,
      };
    }

    const latest = {
      version: v,
      notes: process.env.NOTES,
      pub_date: process.env.PUB_DATE,
      platforms,
    };
    const manifest = {
      version: v,
      pub_date: process.env.PUB_DATE,
      min_macos: "13.0",
      notes: process.env.NOTES,
      dmg: primaryDmg,
      downloads,
      checksums_url: `/releases/v${v}/SHA256SUMS.txt`,
      updater,
    };
    fs.writeFileSync(path.join(stageDir, "latest.json"), JSON.stringify(latest, null, 2) + "\n");
    fs.writeFileSync(path.join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  '

  echo "已生成标准化多架构发布目录 ${stage_dir}："
  ls -lh "$stage_dir"
fi

echo "HJM·CHAT ${version} [${rust_targets[*]}] 构建、签名与校验完成 [${targets}]"
