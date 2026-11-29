#!/usr/bin/env bash
# 一键发布 Hugo 博客到 GitHub Pages（gh-pages 分支）
# 用法:
#   ./deploy.sh                # 构建并推送上线
#   DRAFT=1 ./deploy.sh        # 本地预览构建（包含草稿，不推送）
set -euo pipefail
cd "$(dirname "$0")"

# ---------- 配置 ----------
REPO_URL="${REPO_URL:-git@github.com:Maowj98/blog.git}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-gh-pages}"
BASE_URL="${BASE_URL:-https://maowj98.github.io/blog/}"
GIT_NAME="${GIT_NAME:-Maowj98}"
GIT_EMAIL="${GIT_EMAIL:-maowj98@users.noreply.github.com}"

# Hugo 二进制：优先 PATH，其次仓库上一级的 tools/hugo
if command -v hugo >/dev/null 2>&1; then
  HUGO=hugo
elif [ -x "../tools/hugo" ]; then
  HUGO="../tools/hugo"
else
  echo "❌ 未找到 hugo，请安装 Hugo 或把二进制放到 tools/hugo" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ---------- 1. 构建 ----------
if [ "${DRAFT:-0}" = "1" ]; then
  echo "🔨 草稿模式构建（不部署）: $HUGO server"
  exec "$HUGO" server -D --baseUrl "$BASE_URL"
fi

echo "🔨 构建站点 ..."
"$HUGO" --minify --baseURL "$BASE_URL" -d "$TMP/site" >/dev/null
PAGES=$(find "$TMP/site" -name '*.html' | wc -l | tr -d ' ')
echo "   完成，共 $PAGES 个页面"

# ---------- 2. 准备 gh-pages 工作区 ----------
if git ls-remote --heads "$REPO_URL" "$DEPLOY_BRANCH" | grep -q "$DEPLOY_BRANCH"; then
  echo "📥 拉取 $DEPLOY_BRANCH 分支 ..."
  git clone --quiet --depth 1 --single-branch -b "$DEPLOY_BRANCH" "$REPO_URL" "$TMP/gh"
else
  echo "🌱 $DEPLOY_BRANCH 分支不存在，创建空分支 ..."
  git init -q "$TMP/gh"
  git -C "$TMP/gh" remote add origin "$REPO_URL"
  git -C "$TMP/gh" checkout -q -b "$DEPLOY_BRANCH"
fi

# ---------- 3. 同步产物并提交 ----------
rsync -a --delete --exclude '.git' "$TMP/site/" "$TMP/gh/"
git -C "$TMP/gh" add -A
MSG="site: $(date '+%Y-%m-%d %H:%M')"
if git -C "$TMP/gh" diff --cached --quiet; then
  echo "✅ 内容无变化，无需推送"
  exit 0
fi
git -C "$TMP/gh" -c user.name="$GIT_NAME" -c user.email="$GIT_EMAIL" commit -q -m "$MSG"
echo "🚀 推送到 $DEPLOY_BRANCH ..."
git -C "$TMP/gh" push -q origin "$DEPLOY_BRANCH"

echo "🎉 发布完成: $BASE_URL"
