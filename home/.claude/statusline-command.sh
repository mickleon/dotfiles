#!/usr/bin/env bash
# Claude Code status line: single line, terminal theme colors.
input=$(cat)

j() { printf '%s' "$input" | jq -r "$1 // empty" 2>/dev/null; }

# Стандартные ANSI-цвета берутся из палитры терминала.
CREAM=$'\033[36m'
GREEN=$'\033[32m'
PINK=$'\033[35m'
PEACH=$'\033[33m'
DIM=$'\033[2m'
RST=$'\033[0m'
SEP="${DIM} · ${RST}"

model=$(j '.model.display_name')
effort=$(j '.effort.level')
cwd=$(j '.workspace.current_dir')
[ -z "$cwd" ] && cwd=$(j '.cwd')
used=$(j '.context_window.used_percentage')
size=$(j '.context_window.context_window_size')
# Background agents: not in the documented schema; try likely field names.
bg=$(printf '%s' "$input" | jq -r '
  def n(x): if x == null then empty elif (x|type)=="number" then x elif (x|type)=="array" then (x|length) else empty end;
  (n(.background_agents) // n(.background_tasks) // n(.active_agents) // n(.agents_running) // empty)' 2>/dev/null)

pct() { printf '%.0f%%' "$1"; }

join() { # join non-empty args with separator
  local out="" s
  for s in "$@"; do
    [ -z "$s" ] && continue
    if [ -z "$out" ]; then out="$s"; else out="$out$SEP$s"; fi
  done
  printf '%s' "$out"
}

# Cost from the reseller API: daily / total / total limit.
COST_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/claude-statusline-reseller-cost.json"
COST_TTL=60 # seconds between API calls

cost_values() {
  local token="$API_CLAUDE_TOKEN_FOR_CHECK_LIMITS"
  local key_id="$API_CLAUDE_ID_FOR_CHECK_LIMITS"
  if [ -r "$HOME/.zshenv" ]; then
    [ -z "$token" ] && token=$(grep -m1 '^export API_CLAUDE_TOKEN_FOR_CHECK_LIMITS=' "$HOME/.zshenv" 2>/dev/null | cut -d= -f2- | tr -d '"'"'"'')
    [ -z "$key_id" ] && key_id=$(grep -m1 '^export API_CLAUDE_ID_FOR_CHECK_LIMITS=' "$HOME/.zshenv" 2>/dev/null | cut -d= -f2- | tr -d '"'"'"'')
  fi
  [ -z "$token" ] || [ -z "$key_id" ] && return 1

  local body encoded_id
  encoded_id=$(printf '%s' "$key_id" | jq -sRr @uri) || return 1
  body=$(curl -fsS --max-time 6 -H "Authorization: Bearer $token" \
    "https://reseller.qcode.cc/api/v1/reseller/keys/$encoded_id" 2>/dev/null) || return 1

  printf '%s' "$body" | jq -er '
    select((.daily_cost_usd | type) == "number" and
           (.total_cost_usd | type) == "number" and
           (.total_cost_limit_usd | type) == "number")
    | "\(.daily_cost_usd) \(.total_cost_usd) \(.total_cost_limit_usd)"
  ' 2>/dev/null
}

load_cost() {
  local ts daily total limit values
  if [ -r "$COST_CACHE" ]; then
    read -r ts daily total limit < <(jq -r '[.ts, .daily, .total, .limit] | @tsv' "$COST_CACHE" 2>/dev/null)
    if [[ "$ts" =~ ^[0-9]+$ ]] && [ -n "$daily" ] && [ -n "$total" ] && [ -n "$limit" ] && [ $(( $(date +%s) - ts )) -lt $COST_TTL ]; then
      printf '%s %s %s' "$daily" "$total" "$limit"; return 0
    fi
  fi

  values=$(cost_values) || values=""
  if [ -n "$values" ]; then
    read -r daily total limit <<<"$values"
    mkdir -p "$(dirname "$COST_CACHE")" 2>/dev/null
    jq -n --argjson ts "$(date +%s)" --argjson daily "$daily" --argjson total "$total" --argjson limit "$limit" \
      '{ts:$ts, daily:$daily, total:$total, limit:$limit}' >"$COST_CACHE" 2>/dev/null
    printf '%s %s %s' "$daily" "$total" "$limit"; return 0
  fi

  # API failed: fall back to stale cache.
  if [ -r "$COST_CACHE" ]; then
    jq -er 'select((.daily | type) == "number" and (.total | type) == "number" and (.limit | type) == "number") | "\(.daily) \(.total) \(.limit)"' "$COST_CACHE" 2>/dev/null
    return $?
  fi
  return 1
}

# Line 1
seg_model=""
if [ -n "$model" ]; then
  seg_model="${CREAM}${model}${effort:+ $effort}${RST}"
fi

segcost=""
# Показывать расходы только при подключении к QCode, как в statusline.ts.
qcode_url=${ANTHROPIC_BASE_URL:-}
qcode_host=${qcode_url#https://}
qcode_host=${qcode_host%%/*}
qcode_host=${qcode_host%%:*}
if [[ "$qcode_url" == https://* ]] && [[ "${qcode_host,,}" == qcode.cc || "${qcode_host,,}" == *.qcode.cc ]]; then
  if cost=$(load_cost); then
    read -r c_daily c_total c_limit <<<"$cost"
    money() { awk -v v="$1" 'BEGIN{ if (v == int(v)) printf "$%.0f", v; else printf "$%.2f", v }'; }
    segcost="${PINK}QCode 1d $(money "$c_daily") · total $(money "$c_total")/$(money "$c_limit")${RST}"
  else
    segcost="${PINK}QCode: missing limit credentials or unavailable${RST}"
  fi
fi

# Line 2
segp=""
if [ -n "$cwd" ]; then
  case "$cwd" in
    "$HOME") cwd="~" ;;
    "$HOME"/*) cwd="~${cwd#"$HOME"}" ;;
  esac
  segp="${GREEN}${cwd}${RST}"
fi
segc=""
if [ -n "$used" ]; then
  segc="Ctx $(pct "$used")"
  if [ -n "$size" ]; then
    if [ "$size" -ge 1000000 ] 2>/dev/null; then
      segc="$segc of $(awk -v s="$size" 'BEGIN{printf "%g", s/1000000}')M"
    else
      segc="$segc of $(awk -v s="$size" 'BEGIN{printf "%.0f", s/1000}')k"
    fi
  fi
  segc="${PEACH}${segc}${RST}"
fi
segb=""
if [ -n "$bg" ] && [ "$bg" -gt 0 ] 2>/dev/null; then
  segb="${PEACH}${bg} background agent$([ "$bg" -gt 1 ] && echo s)${RST}"
fi

printf '%s\n' "$(join "$seg_model" "$segp" "$segcost" "$segc" "$segb")"
exit 0
