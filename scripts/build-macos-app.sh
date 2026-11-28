#!/bin/zsh

set -euo pipefail

script_dir="${0:A:h}"
project_root="${script_dir:h}"
app_dir="${project_root}/dist/Lifepane.app"
contents_dir="${app_dir}/Contents"
macos_dir="${contents_dir}/MacOS"
bundle_resources_dir="${contents_dir}/Resources"
resources_dir="${bundle_resources_dir}/Lifepane"
module_cache_dir="${TMPDIR:-/tmp}/life-portal-swift-module-cache"
support_dir="${HOME}/Library/Application Support/Lifepane"
legacy_support_dir="${HOME}/Library/Application Support/Life Portal"
support_data_dir="${support_dir}/data"
target_arch="$(uname -m)"
if [[ "${target_arch}" == "x86_64" ]]; then
  swift_target="x86_64-apple-macosx13.0"
else
  swift_target="arm64-apple-macosx13.0"
fi

# Compile the layered app icon and its legacy .icns fallback with Apple's toolchain.
icon_build_dir="$(mktemp -d "${TMPDIR:-/tmp}/lifepane-icon.XXXXXX")"
trap 'rm -rf "${icon_build_dir}"' EXIT
info_plist="${project_root}/macos/Info.plist"
minimum_version="$(/usr/libexec/PlistBuddy -c 'Print :LSMinimumSystemVersion' "${info_plist}")"

/usr/bin/xcrun actool \
  --compile "${icon_build_dir}" \
  --platform macosx \
  --target-device mac \
  --minimum-deployment-target "${minimum_version}" \
  --app-icon AppIcon \
  --output-partial-info-plist "${icon_build_dir}/AppIcon.plist" \
  "${project_root}/macos/AppIcon.icon"

cp "${info_plist}" "${icon_build_dir}/Info.plist"
/usr/libexec/PlistBuddy -c "Merge \"${icon_build_dir}/AppIcon.plist\"" "${icon_build_dir}/Info.plist"

mkdir -p "${macos_dir}" "${bundle_resources_dir}" "${support_data_dir}"
mkdir -p "${module_cache_dir}"

if [[ ! -f "${support_dir}/.env" && -f "${legacy_support_dir}/.env" ]]; then
  cp "${legacy_support_dir}/.env" "${support_dir}/.env"
  chmod 600 "${support_dir}/.env"
fi

if [[ ! -f "${support_data_dir}/life-portal.sqlite" \
      && -f "${legacy_support_dir}/data/life-portal.sqlite" ]]; then
  /usr/bin/sqlite3 \
    "${legacy_support_dir}/data/life-portal.sqlite" \
    ".backup '${support_data_dir}/life-portal.sqlite'"
fi

rm -rf "${resources_dir}"
mkdir -p "${resources_dir}"
cp "${project_root}/server.js" "${resources_dir}/server.js"
cp "${project_root}/package.json" "${resources_dir}/package.json"
cp -R "${project_root}/public" "${resources_dir}/public"
cp -R "${project_root}/scripts" "${resources_dir}/scripts"
cp -R "${project_root}/node_modules" "${resources_dir}/node_modules"

if [[ ! -f "${support_dir}/.env" && -f "${project_root}/.env" ]]; then
  cp "${project_root}/.env" "${support_dir}/.env"
  chmod 600 "${support_dir}/.env"
fi

if [[ ! -f "${support_data_dir}/life-portal.sqlite" \
      && -f "${project_root}/data/life-portal.sqlite" ]]; then
  /usr/bin/sqlite3 \
    "${project_root}/data/life-portal.sqlite" \
    ".backup '${support_data_dir}/life-portal.sqlite'"
fi

CLANG_MODULE_CACHE_PATH="${module_cache_dir}" \
/usr/bin/swiftc \
  -parse-as-library \
  -O \
  -target "${swift_target}" \
  -module-cache-path "${module_cache_dir}" \
  -framework AppKit \
  -o "${macos_dir}/LifePortalLauncher" \
  "${project_root}/macos/LifePortalLauncher.swift"

cp "${icon_build_dir}/Info.plist" "${contents_dir}/Info.plist"
cp "${icon_build_dir}/Assets.car" "${icon_build_dir}/AppIcon.icns" "${bundle_resources_dir}/"
cp "${project_root}/macos/MenuBarIcon.png" "${bundle_resources_dir}/"

/usr/bin/codesign \
  --force \
  --sign - \
  "${app_dir}"

echo "${app_dir}"
