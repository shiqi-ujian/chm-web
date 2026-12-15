#!/bin/bash
# chm-web 每日备份：打包站点+数据目录到 ${CHM_BACKUP_DIR:-/var/backups/chm-web}，保留最近 KEEP 份。
#
# 改进（2026-08-20）：
#   1) 一致备份（默认）：用 .deploy-tools/backup-snapshot.js 经 better-sqlite3 在线备份
#      API 生成 app.db 一致性快照，再 tar 归档“站点目录 + 数据目录（其中的 app.db 用快照替换）”，
#      比直接 tar WAL 库更安全，且源库无需停机。
#   2) 可用 BACKUP_MODE=tar 回退到旧逻辑（直接 tar，简单直接）。
#   3) 保留最近 CHM_BACKUP_KEEP 份（默认 14）。
#   4) 失败时退出非 0，外部 cron / 运维脚本可感知并告警。
#   5) 空间护栏（2026-12-16）：开写前若空闲不足（上份包 ×1.2 + CHM_BACKUP_MIN_FREE_BYTES，
#      默认 2GiB），先删最旧备份（至少留 1 份）再开写；避免「先 tar 后删」把盘写满。
#
# 用法: bash backup.sh
# 环境变量: CHM_DATA / CHM_SITE / CHM_BACKUP_DIR / CHM_BACKUP_KEEP / CHM_BACKUP_MIN_FREE_BYTES / BACKUP_MODE
set -e

DATA=${CHM_DATA:-/var/chm-web/data}
SITE=${CHM_SITE:-$DATA/site}
BK=${CHM_BACKUP_DIR:-/var/backups/chm-web}
KEEP=${CHM_BACKUP_KEEP:-14}
MIN_FREE=${CHM_BACKUP_MIN_FREE_BYTES:-2147483648}
MODE=${BACKUP_MODE:-sqlite}
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

mkdir -p "$BK"

# 0) 空间护栏：按「最近一份包的 1.2 倍 + 最小余量」预算，不够就先删最旧（至少留 1 份）。
#    2026-12-16 的事故：14 份包占 23.99GB，盘只剩 459MB；旧逻辑先 tar 后删，03:00 必写满。
if [ "$MIN_FREE" -gt 0 ]; then
  newest=$(ls -1t "$BK"/chm-web-*.tar.gz 2>/dev/null | head -1 || true)
  if [ -n "$newest" ]; then
    need=$(( $(stat -c %s "$newest") * 6 / 5 ))
  else
    need=$(( 1024 * 1024 * 1024 ))
  fi
  need=$((need + MIN_FREE))
  while true; do
    free_bytes=$(df -PB1 "$BK" | awk 'NR==2 {print $4}')
    if [ "$free_bytes" -ge "$need" ]; then break; fi
    victim=$(ls -1t "$BK"/chm-web-*.tar.gz 2>/dev/null | tail -1 || true)
    count=$(ls -1 "$BK"/chm-web-*.tar.gz 2>/dev/null | wc -l)
    if [ -z "$victim" ] || [ "$count" -le 1 ]; then
      echo "insufficient space for backup: free=$free_bytes need=$need (keep newest archive)" >&2
      exit 1
    fi
    echo "pre-prune for space: remove $victim (free=$free_bytes need=$need)"
    rm -f -- "$victim"
  done
fi

STAMP=$(date +%Y%m%d-%H%M%S)
TMP=$(mktemp -d "$BK/.chm-web-bk.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

# 1) 一致性 SQLite 快照（在线备份 API，只读源库）
SNAP=""
if [ "$MODE" = "sqlite" ]; then
  DB="$DATA/app.db"
  if [ -f "$DB" ]; then
    SNAP="$TMP/app.db"
    node "$HERE/backup-snapshot.js" "$DB" "$SNAP"
    echo "sqlite snapshot ok: $SNAP"
  else
    echo "no app.db, skip sqlite snapshot"
  fi
fi

# 2) 归档。包含：站点目录 + 数据目录；若生成了快照，把快照放进归档 data/app.db（覆盖原始 app.db）
if [ -n "$SNAP" ]; then
  # 把整个 DATA 树用硬链接放进 staging（同分区零拷贝），再把 app.db 换成快照。
  # ⚠️ 2026-12-16 修正：原实现只 cp 了 app.db 到 stage，会漏掉 private/ 等全部数据文件。
  STAGE_ROOT="$TMP/stage"
  STAGE_DATA="$STAGE_ROOT$DATA"   # DATA 是绝对路径，例如 /var/chm-web/data/data
  mkdir -p "$(dirname "$STAGE_DATA")"
  cp -al "$DATA" "$STAGE_DATA"
  rm -f "$STAGE_DATA/app.db" "$STAGE_DATA/app.db-wal" "$STAGE_DATA/app.db-shm"
  cp "$SNAP" "$STAGE_DATA/app.db"
  tar -czf "$BK/chm-web-$STAMP.tar.gz" -C "$STAGE_ROOT" "${DATA#/}" \
      -C / "${SITE#/}" 2>/dev/null || {
        echo "stage tar failed, fallback to plain tar" >&2
        tar -czf "$BK/chm-web-$STAMP.tar.gz" -C / "${DATA#/}" "${SITE#/}" 2>/dev/null || \
          tar -czf "$BK/chm-web-$STAMP.tar.gz" -C /var/chm-web data
      }
else
  tar -czf "$BK/chm-web-$STAMP.tar.gz" -C / \
    "$(echo "$SITE" | sed 's|^/||')" "$(echo "$DATA" | sed 's|^/||')" 2>/dev/null || \
    tar -czf "$BK/chm-web-$STAMP.tar.gz" -C /var/chm-web data
fi

# 3) 保留最近 KEEP 份
ls -1t "$BK"/chm-web-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f

echo "backup ok: $BK/chm-web-$STAMP.tar.gz ($(du -h "$BK/chm-web-$STAMP.tar.gz" | cut -f1))"
