#!/usr/bin/env bash
set -euo pipefail

# 天工（TianGong）macOS / Linux 卸载脚本
# 用法：bash scripts/uninstall.sh [--target-dir <dir>] [--data-dir <dir>] [--keep-settings] [--purge-data] [--force]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd -P)"

DEFAULT_TARGET_DIR="${HOME}/.gemini/config/plugins/tiangong"
DEFAULT_DATA_DIR="${HOME}/.gemini/antigravity/plugin_data/tiangong"

TARGET_DIR="${DEFAULT_TARGET_DIR}"
DATA_DIR=""
TARGET_DIR_EXPLICIT=0
DATA_DIR_EXPLICIT=0
KEEP_SETTINGS=0
PURGE_DATA=0
FORCE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target-dir)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "[天工] 错误：--target-dir 缺少目录参数" >&2
        exit 1
      fi
      TARGET_DIR="$2"
      TARGET_DIR_EXPLICIT=1
      shift 2
      ;;
    --target-dir=*)
      TARGET_DIR="${1#--target-dir=}"
      if [ -z "${TARGET_DIR}" ]; then
        echo "[天工] 错误：--target-dir 不能为空" >&2
        exit 1
      fi
      TARGET_DIR_EXPLICIT=1
      shift
      ;;
    --data-dir)
      if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
        echo "[天工] 错误：--data-dir 缺少目录参数" >&2
        exit 1
      fi
      DATA_DIR="$2"
      DATA_DIR_EXPLICIT=1
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR="${1#--data-dir=}"
      if [ -z "${DATA_DIR}" ]; then
        echo "[天工] 错误：--data-dir 不能为空" >&2
        exit 1
      fi
      DATA_DIR_EXPLICIT=1
      shift
      ;;
    --keep-settings)
      KEEP_SETTINGS=1
      shift
      ;;
    --purge-data)
      PURGE_DATA=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      echo "用法：$0 [--target-dir <dir>] [--data-dir <dir>] [--keep-settings] [--purge-data] [--force]"
      exit 0
      ;;
    *)
      echo "[天工] 错误：未知参数 $1" >&2
      exit 1
      ;;
  esac
done

if [ "${DATA_DIR_EXPLICIT}" -eq 0 ]; then
  env_data="$(printf '%s' "${PLUGIN_DATA:-}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ -n "${env_data}" ]; then
    DATA_DIR="${env_data}"
  else
    DATA_DIR="${DEFAULT_DATA_DIR}"
  fi
fi

if [ "${KEEP_SETTINGS}" -eq 1 ] && [ "${PURGE_DATA}" -eq 1 ]; then
  echo "[天工] 错误：--keep-settings 与 --purge-data 不能同时使用（默认卸载已保留用户数据）。" >&2
  exit 1
fi

to_lower() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

# 将输入路径词法规范化为绝对路径（兼容不存在的目标目录与 macOS / Linux bash 3.2）
normalize_abs_path() {
  local raw="$1"
  raw="$(printf '%s' "${raw}" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ -z "${raw}" ]; then
    echo ""
    return 1
  fi
  if [ "${raw#/}" = "${raw}" ]; then
    raw="$(pwd -P)/${raw}"
  fi

  local stack=()
  local rest="${raw#/}"
  local part=""
  while [ -n "${rest}" ]; do
    case "${rest}" in
      */*)
        part="${rest%%/*}"
        rest="${rest#*/}"
        ;;
      *)
        part="${rest}"
        rest=""
        ;;
    esac
    case "${part}" in
      ""|".")
        continue
        ;;
      "..")
        if [ "${#stack[@]}" -gt 1 ]; then
          unset "stack[$((${#stack[@]} - 1))]"
          stack=("${stack[@]}")
        else
          stack=()
        fi
        ;;
      *)
        stack+=("${part}")
        ;;
    esac
  done

  if [ "${#stack[@]}" -eq 0 ]; then
    printf '/'
    return 0
  fi

  local out=""
  for part in "${stack[@]}"; do
    out="${out}/${part}"
  done

  # 若父路径存在，尝试物理路径还原（处理 macOS /tmp -> /private/tmp 符号链接）
  local parent_dir="${out%/*}"
  [ -z "${parent_dir}" ] && parent_dir="/"
  local base_name="${out##*/}"
  if [ -d "${parent_dir}" ]; then
    local phys_parent
    phys_parent="$(cd "${parent_dir}" 2>/dev/null && pwd -P || printf '%s' "${parent_dir}")"
    if [ "${phys_parent}" = "/" ]; then
      printf '/%s' "${base_name}"
    else
      printf '%s/%s' "${phys_parent}" "${base_name}"
    fi
  else
    printf '%s' "${out}"
  fi
}

is_ancestor_or_same() {
  local candidate="$1"
  local protected="$2"
  if [ -z "${candidate}" ] || [ -z "${protected}" ]; then
    return 1
  fi
  if [ "${candidate}" = "${protected}" ]; then
    return 0
  fi
  local prefix="${candidate%/}/"
  case "${protected}" in
    "${prefix}"*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

assert_safe_removal_path() {
  local raw_path="$1"
  local role_label="$2"
  local default_allowed_norm="$3"
  local allow_manifest="$4"

  local norm
  norm="$(normalize_abs_path "${raw_path}")" || {
    echo "[天工] 安全拦截：${role_label} 路径不能为空。" >&2
    exit 1
  }

  if [ -z "${norm}" ] || [ "${norm}" = "/" ]; then
    echo "[天工] 安全拦截：禁止删除根目录（${role_label}）：${norm}" >&2
    exit 1
  fi

  local home_norm
  home_norm="$(normalize_abs_path "${HOME}")"
  if is_ancestor_or_same "${norm}" "${home_norm}"; then
    echo "[天工] 安全拦截：禁止删除用户主目录或其父目录（${role_label}）：${norm}" >&2
    exit 1
  fi

  if is_ancestor_or_same "${norm}" "${REPO_ROOT}" || is_ancestor_or_same "${REPO_ROOT}" "${norm}"; then
    echo "[天工] 安全拦截：禁止删除天工源码仓库目录（${role_label}）：${norm}" >&2
    exit 1
  fi

  if [ -e "${norm}/.git" ]; then
    echo "[天工] 安全拦截：目标包含 .git 版本库，拒绝删除（${role_label}）：${norm}" >&2
    exit 1
  fi

  local sys_dir
  for sys_dir in "/bin" "/sbin" "/usr" "/etc" "/var" "/tmp" "/opt" "/System" "/Library" "/Applications" "/Users" "/home" "/root" "/private" "/private/tmp" "/private/var"; do
    if [ "${norm}" = "${sys_dir}" ]; then
      echo "[天工] 安全拦截：禁止删除系统目录或临时根目录（${role_label}）：${norm}" >&2
      exit 1
    fi
  done

  if [ -L "${norm}" ]; then
    echo "[天工] 安全拦截：拒绝递归删除符号链接目录（${role_label}）：${norm}" >&2
    exit 1
  fi

  local seg_count=0
  local has_tiangong_seg=0
  local leaf=""
  local rest="${norm#/}"
  local seg=""
  while [ -n "${rest}" ]; do
    case "${rest}" in
      */*)
        seg="${rest%%/*}"
        rest="${rest#*/}"
        ;;
      *)
        seg="${rest}"
        rest=""
        ;;
    esac
    [ -z "${seg}" ] && continue
    seg_count=$((seg_count + 1))
    leaf="${seg}"
    if [ "$(to_lower "${seg}")" = "tiangong" ]; then
      has_tiangong_seg=1
    fi
  done

  if [ "${seg_count}" -lt 2 ]; then
    echo "[天工] 安全拦截：路径层级过浅，拒绝删除（${role_label}）：${norm}" >&2
    exit 1
  fi

  local leaf_lower
  leaf_lower="$(to_lower "${leaf}")"
  local leaf_matches_tiangong=0
  case "${leaf_lower}" in
    tiangong|tiangong-*|tiangong_*|*-tiangong|*_tiangong|*-tiangong-*|*_tiangong_*)
      leaf_matches_tiangong=1
      ;;
  esac

  local matches_default=0
  if [ "${norm}" = "${default_allowed_norm}" ]; then
    matches_default=1
  fi

  local matches_manifest=0
  if [ "${allow_manifest}" -eq 1 ] && [ -f "${norm}/plugin.json" ]; then
    if grep -Eq '"name"[[:space:]]*:[[:space:]]*"tiangong"' "${norm}/plugin.json" 2>/dev/null; then
      matches_manifest=1
    fi
  fi

  if [ "${has_tiangong_seg}" -eq 0 ] && [ "${leaf_matches_tiangong}" -eq 0 ] && [ "${matches_default}" -eq 0 ] && [ "${matches_manifest}" -eq 0 ]; then
    echo "[天工] 安全拦截：目标路径未包含 tiangong 目录段且未匹配天工插件目录（${role_label}）：${norm}" >&2
    exit 1
  fi

  printf '%s' "${norm}"
}

DEFAULT_TARGET_NORM="$(normalize_abs_path "${DEFAULT_TARGET_DIR}")"
DEFAULT_DATA_NORM="$(normalize_abs_path "${DEFAULT_DATA_DIR}")"

TARGET_NORM="$(assert_safe_removal_path "${TARGET_DIR}" "插件安装目录" "${DEFAULT_TARGET_NORM}" 1)"
SHOULD_PURGE_DATA=0
if [ "${PURGE_DATA}" -eq 1 ] && [ "${KEEP_SETTINGS}" -eq 0 ]; then
  SHOULD_PURGE_DATA=1
fi

DATA_NORM="$(normalize_abs_path "${DATA_DIR}")"
if [ "${SHOULD_PURGE_DATA}" -eq 1 ]; then
  DATA_NORM="$(assert_safe_removal_path "${DATA_DIR}" "用户数据目录" "${DEFAULT_DATA_NORM}" 0)"
fi
if [ "${SHOULD_PURGE_DATA}" -eq 0 ] && is_ancestor_or_same "${TARGET_NORM}" "${DATA_NORM}"; then
  echo "[天工] 安全拦截：目标插件目录包含用户数据目录（${DATA_NORM}），保留数据模式下拒绝删除（如需删除请显式传 --purge-data）：${TARGET_NORM}" >&2
  exit 1
fi

if [ "${FORCE}" -eq 0 ] && [ -t 0 ]; then
  if [ "${SHOULD_PURGE_DATA}" -eq 1 ]; then
    printf '[天工] 确认卸载插件目录 %s 并彻底清除用户数据 %s？[y/N] ' "${TARGET_NORM}" "${DATA_NORM}"
  else
    printf '[天工] 确认卸载插件目录 %s（用户数据 %s 将保留）？[y/N] ' "${TARGET_NORM}" "${DATA_NORM}"
  fi
  read -r reply
  case "$(to_lower "${reply}")" in
    y|yes)
      ;;
    *)
      echo "[天工] 已取消卸载。"
      exit 0
      ;;
  esac
fi

# 卸载前优雅停止运行中的 Sidecar（仅当目标对应当前数据目录时，全部 Fail-Open）
SHOULD_PROBE_RUNTIME=0
if [ "${DATA_DIR_EXPLICIT}" -eq 1 ] || [ -n "${PLUGIN_DATA:-}" ] || [ "${TARGET_NORM}" = "${DEFAULT_TARGET_NORM}" ] || [ "${SHOULD_PURGE_DATA}" -eq 1 ]; then
  SHOULD_PROBE_RUNTIME=1
fi

if [ "${SHOULD_PROBE_RUNTIME}" -eq 1 ] && command -v node >/dev/null 2>&1; then
  STOPPED_COUNT="$(TG_UNINSTALL_DATA_DIR="${DATA_NORM}" node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const http = require("node:http");

    async function main() {
      const stoppedPids = [];
      try {
        const runtimeDir = path.join(process.env.TG_UNINSTALL_DATA_DIR || "", "runtime");
        if (!runtimeDir || !fs.existsSync(runtimeDir)) {
          process.stdout.write("0");
          return;
        }
        const entries = fs.readdirSync(runtimeDir).filter((f) => f.endsWith(".json"));
        for (const name of entries) {
          try {
            const rawText = fs.readFileSync(path.join(runtimeDir, name), "utf8").replace(/^\uFEFF/, "");
            if (!rawText.trim()) continue;
            const rec = JSON.parse(rawText);
            if (!rec || typeof rec !== "object" || rec.id !== "tiangong-bridge") continue;
            if (!Number.isInteger(rec.pid) || rec.pid <= 0) continue;
            if (!Number.isInteger(rec.port) || rec.port < 1 || rec.port > 65535) continue;
            if (typeof rec.token !== "string" || !/^[a-f0-9]{48}$/.test(rec.token)) continue;
            try {
              process.kill(rec.pid, 0);
            } catch {
              continue;
            }
            const okStop = await new Promise((resolve) => {
              const req = http.request(
                {
                  hostname: "127.0.0.1",
                  port: rec.port,
                  path: "/runtime/stop",
                  method: "POST",
                  headers: {
                    Authorization: "Bearer " + rec.token,
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    "Content-Length": "2"
                  },
                  timeout: 3000
                },
                (resp) => {
                  let body = "";
                  resp.on("data", (chunk) => { body += chunk; });
                  resp.on("end", () => {
                    try {
                      const parsed = JSON.parse(body);
                      resolve(Boolean(parsed && parsed.ok === true && parsed.stopping === true));
                    } catch {
                      resolve(false);
                    }
                  });
                }
              );
              req.on("timeout", () => { req.destroy(); resolve(false); });
              req.on("error", () => resolve(false));
              req.write("{}");
              req.end();
            });
            if (okStop) stoppedPids.push(rec.pid);
          } catch {
            // Fail-Open：忽略单条异常记录
          }
        }
        if (stoppedPids.length > 0) {
          for (let i = 0; i < 20; i += 1) {
            let anyAlive = false;
            for (const pid of stoppedPids) {
              try {
                process.kill(pid, 0);
                anyAlive = true;
                break;
              } catch {
                // 进程已退出
              }
            }
            if (!anyAlive) break;
            await new Promise((r) => setTimeout(r, 100));
          }
        }
      } catch {
        // Fail-Open：忽略 runtime 读取异常
      }
      process.stdout.write(String(stoppedPids.length));
    }

    main().catch(() => process.stdout.write("0"));
  ' 2>/dev/null || echo "0")"
  if [ "${STOPPED_COUNT:-0}" -gt 0 ] 2>/dev/null; then
    echo "[天工] 已通知运行中的 Sidecar 优雅退出（共 ${STOPPED_COUNT} 个实例）。"
  fi
fi

if [ -e "${TARGET_NORM}" ]; then
  rm -rf "${TARGET_NORM}"
  echo "[天工] 已删除插件目录：${TARGET_NORM}"
else
  echo "[天工] 插件目录不存在，已跳过：${TARGET_NORM}"
fi

if [ "${SHOULD_PURGE_DATA}" -eq 1 ]; then
  if [ -e "${DATA_NORM}" ]; then
    rm -rf "${DATA_NORM}"
    echo "[天工] 已清除用户数据目录：${DATA_NORM}"
  else
    echo "[天工] 用户数据目录不存在，已跳过：${DATA_NORM}"
  fi
else
  echo "[天工] 已保留用户数据目录：${DATA_NORM}"
fi

echo "[天工] 卸载完成。"
