# 每日博客发布 — 执行记录

## 2026-12-14 21:25 — 执行成功

- 起始状态：main 领先 origin/main 1 个提交（e422b39，MySQL 源码系列第 1 篇）；origin/gh-pages 上一次发布为 844cb2a（2026-12-06）。
- `git push origin main`：成功，ccbfeca..e422b39 main -> main，一次通过。
- `./deploy.sh`：成功，Hugo 构建 165 页，gh-pages 新提交 ecbf26c（site: 2026-12-14 21:25），发布 https://maowj98.github.io/blog/ 。
- 核验：`git fetch origin main gh-pages` 后 HEAD == origin/main == e422b39，`git status -sb` 为 `## main...origin/main`（无 ahead/behind），已同步。
- 核验 gh-pages：新增 mysql/ 专栏页、categories/mysql、tags/mysql 等标签页，以及 `mysql/sql-lifecycle-source/index.html`（标题「MySQL 源码解析（一）：一条 SQL 的完整调用链，与 InnoDB 的页/表空间世界观」），即本次已提交的最新文章页面确已上线分支。

## 笔记（供后续执行参考）

- 本次发布期间工作区并行出现未提交内容：`content/mysql/btree-index-source.md`（系列第 2 篇）、改动的 `content/mysql/_index.md` 与 `README.md`，mtime 21:25，晚于构建时点，故未被本次构建收录，gh-pages 无 `mysql/btree-index-source/index.html`。属下一次发布的内容，不视为本次失败；后续运行应先 git add/commit 再 push + deploy。
- 新文章 URL 规律：`/blog/{section}/{filename}/`，如 `/blog/mysql/sql-lifecycle-source/`。
- 核验 gh-pages 内容用 `git ls-tree -r --name-only origin/gh-pages` + `git show origin/gh-pages:<path>`，比线上 HTTP 更可靠；GitHub Pages CDN 传播历史上存在短暂 404 延迟。
- `.workbuddy/` 为未跟踪的记忆目录，勿提交。
