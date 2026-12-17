# Automation: 推送并发布 hugo 博客

## 2026-12-04 22:10 — 执行成功

- `git push origin main`：`a8cce38..cbda570`，推送 commit cbda570《Redis 源码解析（四）：对象系统》（新增 content/redis/object-encoding-source.md）。均一次成功，无重试。
- `./deploy.sh`：Hugo 构建 137 页，gh-pages 推送成功，远端 gh-pages HEAD 更新为 51aff3e。
- 线上验证：站点 200；新文章 https://maowj98.github.io/blog/redis/object-encoding-source/ 返回 200 且包含"对象系统"内容。

## 笔记（供后续执行参考）

- deploy.sh 结构：临时目录构建 → clone gh-pages → rsync → commit(`site: 日期`) → push，安全可靠；无变更时会输出"内容无变化"并 exit 0。
- 新文章 URL 规律为 /blog/{section}/{filename}/，即 /blog/redis/object-encoding-source/，不是 /posts/ 下。
- 工作区有未跟踪目录 .workbuddy/（记忆文件），不影响推送，勿提交。
