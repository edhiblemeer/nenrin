#!/usr/bin/env bash
# nenrin dream nightly runner (Linux/macOS cron).
#
# 各 lane の cwd で `bun hooks/nenrin-dream.ts` を実行し、stdout/stderr を
# capture、exit code を check、log を <cwd>/.nenrin/cron.log に append、
# 失敗時は NENRIN_ALERT_SCRIPT (Discord post 等) 経由で 60 秒以内に push する。
#
# Issue: https://github.com/edhiblemeer/nenrin/issues/10
# Root cause: meer lane 22:00 dream ingest 76 分 誰にも届かず (2026-07-31).
# Fix: 失敗が「静か」に消えないよう、外部 alert path を強制する。
#
# Usage:
#   ./dream-nightly.sh --cwd /home/user/lanes/meer-manager
#   ./dream-nightly.sh --cwd /path/to/lane --dry-run
#
# Exit codes:
#   0  = success
#   1  = dream exit != 0 (alert sent)
#   2  = dream timeout (alert sent)
#   3  = alert send failed
#   4  = arg / env error (bun missing, cwd missing)

set -u
# 意図的に set -e はしない: bun 失敗を掴んで alert したい。

# --- defaults ---------------------------------------------------------------

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
NENRIN_REPO_DEFAULT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"

CWD=""
NENRIN_REPO="${NENRIN_REPO_DEFAULT}"
ALERT_SCRIPT="${NENRIN_ALERT_SCRIPT:-}"
TIMEOUT_SEC=300
ALERT_TIMEOUT_SEC=60
DRY_RUN=0

usage() {
  sed -n '1,25p' "$0" | sed 's/^# \{0,1\}//'
  exit 4
}

# --- args -------------------------------------------------------------------

while [[ $# -gt 0 ]]; do
  case "$1" in
    --cwd)                CWD="$2";               shift 2 ;;
    --nenrin-repo)        NENRIN_REPO="$2";       shift 2 ;;
    --alert-script)       ALERT_SCRIPT="$2";      shift 2 ;;
    --timeout-sec)        TIMEOUT_SEC="$2";       shift 2 ;;
    --alert-timeout-sec)  ALERT_TIMEOUT_SEC="$2"; shift 2 ;;
    --dry-run)            DRY_RUN=1;              shift   ;;
    -h|--help)            usage ;;
    *) echo "unknown arg: $1" >&2; exit 4 ;;
  esac
done

if [[ -z "${CWD}" ]]; then
  CWD="$(pwd)"
fi

HOOK_FILE="${NENRIN_REPO}/hooks/nenrin-dream.ts"
LOG_DIR="${CWD}/.nenrin"
LOG_FILE="${LOG_DIR}/cron.log"

if [[ ! -d "${CWD}" ]];       then echo "cwd not found: ${CWD}"       >&2; exit 4; fi
if [[ ! -f "${HOOK_FILE}" ]]; then echo "hook not found: ${HOOK_FILE}" >&2; exit 4; fi
mkdir -p "${LOG_DIR}"

# alert script fallback: <cwd>/scripts/discord_secretary_post.py
if [[ -z "${ALERT_SCRIPT}" ]]; then
  ALERT_SCRIPT="${CWD}/scripts/discord_secretary_post.py"
fi

# --- helpers ----------------------------------------------------------------

iso_ts() { date +%Y-%m-%dT%H:%M:%S%z; }

log_line() {
  printf '[%s] %s\n' "$(iso_ts)" "$1" >> "${LOG_FILE}"
}

send_alert() {
  local msg="$1"
  local to="${ALERT_TIMEOUT_SEC}"
  if [[ ! -f "${ALERT_SCRIPT}" ]]; then
    log_line "ALERT_SCRIPT not found: ${ALERT_SCRIPT} (message dropped: ${msg})"
    return 1
  fi
  # coreutils timeout があれば使う (SLA=60s)
  local timeout_bin
  timeout_bin="$(command -v timeout || true)"
  local rc=0
  if [[ -n "${timeout_bin}" ]]; then
    "${timeout_bin}" "${to}" python "${ALERT_SCRIPT}" "${msg}" \
      >>"${LOG_FILE}" 2>>"${LOG_FILE}" || rc=$?
  else
    python "${ALERT_SCRIPT}" "${msg}" >>"${LOG_FILE}" 2>>"${LOG_FILE}" || rc=$?
  fi
  if [[ ${rc} -eq 0 ]]; then
    log_line "ALERT_OK sent via ${ALERT_SCRIPT}"
    return 0
  fi
  # timeout(1) は 124 で kill
  if [[ ${rc} -eq 124 ]]; then
    log_line "ALERT_TIMEOUT after ${to}s: ${ALERT_SCRIPT}"
  else
    log_line "ALERT_FAIL exit=${rc}: ${ALERT_SCRIPT}"
  fi
  return 1
}

# --- main -------------------------------------------------------------------

log_line "START cwd=${CWD} repo=${NENRIN_REPO} dryRun=${DRY_RUN} timeout=${TIMEOUT_SEC}s"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  msg="[nenrin dream DRY-RUN] $(iso_ts) cwd=${CWD} — alert path test only"
  if send_alert "${msg}"; then
    log_line "DRY_RUN_END ok=1"
    exit 0
  else
    log_line "DRY_RUN_END ok=0"
    exit 3
  fi
fi

hook_input=$(printf '{"cwd":%s,"trigger":"cron.nightly"}' "$(printf '%s' "${CWD}" | python -c 'import json,sys; print(json.dumps(sys.stdin.read()))')")

stdout_file=$(mktemp)
stderr_file=$(mktemp)
trap 'rm -f "${stdout_file}" "${stderr_file}"' EXIT

timeout_bin="$(command -v timeout || true)"
rc=0
if [[ -n "${timeout_bin}" ]]; then
  # -k で猶予 10s の SIGKILL fallback
  (cd "${CWD}" && printf '%s' "${hook_input}" \
    | "${timeout_bin}" -k 10 "${TIMEOUT_SEC}" bun "${HOOK_FILE}") \
    >"${stdout_file}" 2>"${stderr_file}" || rc=$?
else
  (cd "${CWD}" && printf '%s' "${hook_input}" | bun "${HOOK_FILE}") \
    >"${stdout_file}" 2>"${stderr_file}" || rc=$?
fi

stdout_content="$(cat "${stdout_file}")"
stderr_content="$(cat "${stderr_file}")"

log_line "END exit=${rc} stdout_bytes=${#stdout_content} stderr_bytes=${#stderr_content}"
[[ -n "${stdout_content}" ]] && log_line "STDOUT ${stdout_content}"
[[ -n "${stderr_content}" ]] && log_line "STDERR ${stderr_content}"

# timeout(1) 由来: 124
if [[ ${rc} -eq 124 ]]; then
  msg="[nenrin dream TIMEOUT] $(iso_ts) cwd=${CWD} — exceeded ${TIMEOUT_SEC}s. tail: ${stderr_content:0:500}"
  send_alert "${msg}" || exit 3
  exit 2
fi

# 失敗判定: exit != 0 OR stderr が空でない (nenrin-dream は success 時 silent)
if [[ ${rc} -ne 0 ]] || [[ -n "${stderr_content}" ]]; then
  msg="[nenrin dream FAIL] $(iso_ts) cwd=${CWD} exit=${rc}
stderr: ${stderr_content:0:500}"
  send_alert "${msg}" || exit 3
  exit 1
fi

exit 0
