<div align="center">

# 🚀 JasonMao技术博客 · JasonMao's Tech Blog

**从零散记录到完整知识体系 —— Java / Python / Go / Vue 四语言技术博客 · 中间件（Redis / MySQL / RocketMQ）源码连载**

[Hugo](https://gohugo.io) · [GitHub Pages](https://pages.github.com) · 自建主题 devnote · 零外部依赖 · 国内秒开

[![Live](https://img.shields.io/badge/🌐_在线阅读-maowj98.github.io%2Fblog-6d5cff?style=for-the-badge)](https://maowj98.github.io/blog/)
![Hugo](https://img.shields.io/badge/Hugo-v0.170-ff4088?style=for-the-badge&logo=hugo&logoColor=white)
![Articles](https://img.shields.io/badge/文章-44%20篇-0ea5e9?style=for-the-badge)
![Pages](https://img.shields.io/badge/GitHub_Pages-自动部署-181717?style=for-the-badge&logo=github&logoColor=white)

[**中文**](#-项目介绍中文) · [**English**](#-overview-english)

</div>

---

<a id="-项目介绍中文"></a>
## 📖 项目介绍（中文）

这是一个基于 **Hugo** 静态框架 + **GitHub Pages** 托管的**个人技术知识库**，收录 **44 篇**成体系的技术笔记。内容不是零散的技巧堆砌，而是按「**语言 → 框架**」「**中间件 → 源码系列**」两级结构组织的完整学习路线，尤其侧重 **Java 后端源码解析**、**高并发实战**与**中间件源码连载（Redis / MySQL / RocketMQ）**。

> 🔗 **在线阅读地址：** https://maowj98.github.io/blog/

### 🗺️ 知识体系总览

| 语言 | 方向 | 篇数 | 核心内容 | 直达 |
|:---:|:---|:---:|:---|:---|
| ☕ **Java** | Spring 源码 | 6 | IoC 启动、Bean 生命周期、循环依赖三级缓存、AOP、事务传播 | [进入](https://maowj98.github.io/blog/java/spring/) |
| ☕ **Java** | Spring Boot 源码 | 7 | run 启动全流程、自动装配、自定义 Starter、内嵌 Tomcat、配置绑定、IDEA 热加载插件原理 | [进入](https://maowj98.github.io/blog/java/springboot/) |
| ☕ **Java** | Spring Cloud 高并发 | 6 | Gateway 调优、Nacos 容量、Feign 超时、Sentinel 限流、秒杀端到端 | [进入](https://maowj98.github.io/blog/java/springcloud/) |
| 🐍 **Python** | Django / Flask | 2 | MTV 架构 + ORM + DRF；蓝图 + 请求上下文 + SQLAlchemy | [进入](https://maowj98.github.io/blog/python/) |
| 🐹 **Go** | Gin / Echo | 2 | 路由/中间件/绑定校验；Handler 返 error 设计与双框架对比选型 | [进入](https://maowj98.github.io/blog/golang/) |
| 🖖 **Vue** | Vue 3 核心 / 工程化 | 2 | Proxy 响应式 + 组合式 API；Router 权限 + Pinia + Vite | [进入](https://maowj98.github.io/blog/vue/) |
| ⚡ **中间件 · Redis** | 源码解析 | 7 | SDS 内存设计哲学、dict 渐进式 rehash、跳表与 zset、对象系统 type/encoding、事件循环 ae.c、RDB/AOF 持久化、主从复制 psync/repl_backlog/无盘复制；系列已收官 | [进入](https://maowj98.github.io/blog/middleware/redis/) |
| 🐬 **中间件 · MySQL** | 源码解析 | 7 | 一条 SQL 的完整调用链、handler 引擎边界、InnoDB 表空间/段/区/页/行世界观与缓冲池 LRU midpoint；B+树定位、`row_search_mvcc` 与回表代价、ICP/MRR/覆盖索引；`trx_t`/ReadView 可见性判据、版本链与 RC/RR 快照粒度；redo 流水线、mtr、checkpoint 水位与崩溃恢复、flush 三档 RPO 合同；binlog 与两阶段提交、ordered_commit 组提交、崩溃裁决树、sync_binlog 九宫格、ROW 格式与 GTID；锁模式兼容矩阵、next-key/gap/插入意向锁与 RR 幻读防线、死锁检测 O(n) 风暴与热点行治理；复制与高可用——Binlog_sender 三段流水线、LOGICAL_CLOCK 并行回放、AFTER_SYNC 无损半同步、GTID 集合运算与自动 failover 三角债；**七篇收官** | [进入](https://maowj98.github.io/blog/middleware/mysql/) |
| 🔔 **中间件 · RocketMQ** | 源码解析 | 5 | 消息存储总纲——CommitLog 把所有队列混写一条文件的反范式豪赌、asyncPutMessage 的锁边界纪律、MappedFile mmap 定长分段与 offset 命名、ConsumeQueue 20 字节定长索引、ReputMessageService 异步派发、IndexFile 哈希桶、分段删除的粒度陷阱；刷盘与复制——FlushRealTimeService 定时 fsync vs GroupCommitService 组批、transientStorePool 堆外池、HAService 拉式复制与 slaveAckOffset 状态机、brokerRole 三档与 FLUSH_SLAVE_TIMEOUT 的降级语义、Dledger 多数派世界观、五档 RPO 合同表；消费进度——queueOffset「条号而非字节号」的语义、5 秒异步批量 + oneway 提交制造的制度性重复窗口、resetOffsetByTime 的 ConsumeQueue 二分与 storeTime 时间语义陷阱、PULL_OFFSET_MOVED 静默挪位、广播模式把进度存在客户端的代价、从 0 重放与跳到末尾的事故决策表；事务消息——半消息的 topic 换身术与「不可见=物理换房间」、commit 重投/rollback 墓碑的 half-op 差集对账、与 InnoDB 裁决树互为镜像、60 秒回查轮询与队列锁、回查上限强制回滚的丢消息事故、与顺序/延迟/广播的互斥边界、5.x Pop 原地翻转；定时与延迟——「队列=档位」的磁盘时间轮与队首即停扫描、`delayOffset.json` 条号游标、出队第二次写与 storeTime 漂移、4.x 弃用内存时间轮的恢复成本账与 3.6+ TimerWheel、`reconsumeTimes+3` 递推的指数退避表、顺序消费挂起队列特例、DLQ 的运维三件套；**进行中** | [进入](https://maowj98.github.io/blog/middleware/rocketmq/) |

**合计 44 篇**（Redis 源码连载 7 篇、MySQL 源码连载 7 篇均已收官；RocketMQ 源码连载进行中），其中 **Java 专栏 19 篇**为主线深度内容（源码解析 × 13 + 高并发实战 × 6）。

### ☕ Java 主线一：Spring / Spring Boot 源码解析（13 篇）

用「系列编号」串成可直接跟读的源码主线，每篇都从**方法调用链**层面讲透，而非停留在 API 用法。

- **Spring 源码三部曲 + 专题**
  1. `refresh()` 十二步 —— 容器启动骨架
  2. Bean 生命周期三部曲与扩展点全景（`doCreateBean`）
  3. 循环依赖与**三级缓存的必然性**（`getEarlyBeanReference` 与 AOP 的关系）
  4. AOP 代理的创建与方法拦截链路（JDK vs CGLIB 选择逻辑）
  5. `@Transactional` 实现链路与 7 种**传播行为**源码 + 失效清单
  6. Spring 核心：IoC / DI / AOP 概念打底篇

- **Spring Boot 源码五部曲**
  1. `SpringApplication.run` 启动全流程
  2. 自动装配机制：从注解到生效（含 2.7→3.x `imports` 迁移坑）
  3. 自定义 Starter 的完整工程实践（rate-limit-starter 示例）
  4. 内嵌 Tomcat 是如何被启动的（`onRefresh()` 时序 + 优雅停机）
  5. 配置绑定 `Binder` 与 `@ConfigurationProperties`（松散绑定/绑定三策略）
  - 番外：`spring-hot-reload` IDEA 热加载插件的由来、增量编译与 JDI HotSwap 关键源码

### ☕ Java 主线二：Spring Cloud 高并发实战（6 篇）

以 **Spring Cloud Alibaba** 为主线，按流量进入的顺序组织，收官篇把所有组件串成一套经受过双十一级流量检验的参考架构。

1. 微服务整体架构打底（Nacos / OpenFeign / Gateway / Sentinel）
2. **Gateway 网关层**的并发架构与调优（Reactor 线程模型、10 万 QPS 分层）
3. **Nacos** 注册配置中心的容量与稳定性（AP/CP 选型、推送风暴、长轮询优化）
4. **OpenFeign** 调用层的超时预算、连接复用与重试放大效应
5. **Sentinel** 限流熔断的工业级配置（滑动窗口、热点参数、系统自适应保护）
6. **秒杀系统端到端设计** —— 流量洪峰到最终一致（缓存三件套、库存扣减、MQ 异步化、超卖防治）

### ⚡ Redis 源码连载（7 篇，按 weight 顺序跟读，已收官）

从最底层字节结构一路走到持久化与复制，每篇只拆一条主线，前后彼此呼应：

1. SDS —— 字符串背后的内存设计哲学
2. dict 渐进式 rehash —— 把一次停顿拆进一万个请求里
3. 跳表 —— 为什么 zset 放弃了红黑树
4. 对象系统 —— type 与 encoding 分离换来的一生自由
5. 事件循环 —— 1500 行 ae.c 撑起的单线程帝国
6. 持久化 —— fork、fsync 与一次和磁盘的谈判
7. 主从复制 —— psync、环形缓冲与「复制不是备份」（系列收官）

### 🐬 MySQL 源码连载（7 篇，按 weight 顺序跟读，系列收官）

与 Redis 一致，按「依赖展开方向」编号：先立调用链与最小存储单位的坐标系，再逐段放大索引、事务、日志与锁。

1. 一条 SQL 的完整调用链，与 InnoDB 的页/表空间世界观（总纲：`do_command` → `mysql_parse` → `JOIN::optimize` → `handler` → `row_search_mvcc` → `buf_page_get_gen`）
2. B+树索引、`row_search_mvcc` 与回表的真实代价（聚簇/二级索引物理差异、页内槽目录二分、ICP / MRR / 覆盖索引、页分裂与写放大）
3. 事务与 MVCC——ReadView 判据、版本链，以及快照读为什么不加锁（`trx_t` 懒启动、四元组判据、`trx_undo_prev_version_build`、RC/RR 的 view_open 分岔、半一致读）
4. redo、checkpoint 与崩溃恢复——WAL 是一场对磁盘的谈判（log_writer/flusher/notifier 三线程流水线与组批、log_buffer 环形停写、mtr 页级原子边界、checkpoint 水位与 RTO、恢复三段扫描/前滚/回滚、`flush_log_at_trx_commit` 三档 RPO 合同、undo 表空间与 purge）
5. binlog 与两阶段提交——两份日志之间的那场婚姻谈判（redo/binlog 分工与历史割裂、`ordered_commit` 三段流水线与崩溃裁决树「以 binlog 为准」、组提交双流水线、`sync_binlog` × `trx_commit` 九宫格、ROW/STATEMENT/MIXED 源码分岔、binlog 轮转 purge 与 GTID）
6. 锁与死锁检测——gap lock 撑起的世界与 O(n) 风暴（锁模式兼容矩阵与意向锁、next-key/gap/插入意向锁与 RR 幻读防线、`lock_check_dup` 经典死锁模板、`DeadlockDetector` 等待图与热点行风暴、`deadlock_detect=OFF`+低超时的适用场景、半一致读伏笔回收、死锁日志解读）
7. 复制与高可用——IO线程、SQL线程与主库断电那一秒（`Binlog_sender` 与 dump 线程、relay log 的 WAL 递归、`LOGICAL_CLOCK` 把锁关系变成并行依赖图、`AFTER_SYNC` vs `BEFORE_SYNC` 的 RPO 分界、GTID 集合运算与位点自愈、自动 failover 三角债与 MGR、系列收官）
- 下一系列：RocketMQ 源码（已开更，见下方连载）

### 🔔 RocketMQ 源码连载（进行中，按 weight 顺序跟读）

延续 Redis / MySQL 的「依赖展开方向」编号法：先立存储骨架的坐标系，再逐层放大持久化、消费进度、事务与高可用。

1. 消息存储——CommitLog 把所有队列混写一条文件的那场豪赌（`asyncPutMessage` 的全局锁边界与 SpinLock 降级、MappedFile mmap 定长分段与 offset 命名、BLANK 对齐与魔数恢复、ConsumeQueue 20 字节定长索引、ReputMessageService 异步派发与 `DispatchBehindBytes`、IndexFile 哈希桶、分段删除的粒度陷阱）
2. 刷盘与复制——同步双写、异步复制与那条 RPO 的红线（`handleDiskFlush`/`handleHA` 两条尾巴与三层持久化边界、`FlushRealTimeService` 定时 fsync 的全量扫描坑、`GroupCommitService` 双 List 交换组批（MySQL `log_writer` 组批的递归）、SYNC_FLUSH 把磁盘尾延迟传导给 processor 线程池、`HAService` 拉式复制与 `slaveAckOffset`、`TRANSIENT/RUNNING/SUSPEND` 状态机与保留窗口死结、`FLUSH_SLAVE_TIMEOUT` 不是失败而是 RPO 未兑现、Dledger 多数派、五档 RPO 合同表）
3. 消费进度——offset 提交、二分重置与一次事故现场的重放（queueOffset「条号而非字节号」的语义与 20 字节定长换来的 O(1) 寻址、5 秒异步批量 + oneway 提交的制度性重复窗口、`consumerOffset.json` 全量落盘、offset 表的主从同步暗线、`resetOffsetByTime` 的 ConsumeQueue 二分与 storeTime 时间语义、`PULL_OFFSET_MOVED` 静默挪位、从 0 重放 vs 跳到末尾的三问决策框架、广播模式 `LocalFileOffsetStore` 的代价、5.x Pop 模式预告）
4. 事务消息——半消息、回查与两阶段裁决树的消息队列分身（「最终可见」而非原子提交的合同辨析、半消息 topic 换身术与「不可见=物理换房间」、commit 重投/rollback 墓碑的 half-op 差集对账、与 InnoDB `prepared`/binlog 裁决树互为镜像、`TransactionalMessageCheckService` 60 秒轮询与队列锁、回查上限强制回滚的丢消息事故与事务登记表、与顺序/延迟/广播的互斥边界、5.x Pop 原地翻转的架构收敛）
5. 定时与延迟——SCHEDULE_TOPIC 的磁盘时间轮与重试退避契约（「队列=档位」把按时间排序转成按写入顺序、`ScheduleMessageService` 队首即停扫描与 `delayOffset.json` 条号游标、出队重投的第二次写与 storeTime 时间坐标系漂移、4.x 弃用内存时间轮的恢复成本账与 3.6+ TimerWheel 磁盘桶链表、`reconsumeTimes+3` 起步 10s 指数退避封顶 2h、顺序消费 `SUSPEND_CURRENT_QUEUE` 挂起特例、`maxReconsumeTimes` 耗尽进 `%DLQ%` 与 DLQ 运维三件套）
- 计划中的系列顺序：高可用 Dledger 与 NameServer 路由（收官）

### 🛠️ 技术栈与特性

- **框架**：Hugo v0.170 extended（Go 编写，构建 < 100ms）
- **主题**：自建 `devnote` 主题（玻璃拟态 + 霓虹渐变 + 动画时间轴），**零 CDN 依赖**
- **功能**：🌓 深色/浅色模式、🔍 离线全文搜索、📑 文章目录 TOC + 滚动高亮、📊 阅读进度条、📋 代码一键复制、🗓️ 归档时间轴（按时间/按体系双视图）、🏷️ 标签/分类、📡 RSS、🔗 旧链接 aliases 重定向
- **部署**：GitHub Pages（`gh-pages` 分支），`deploy.sh` 一键发布

### 📁 目录结构

```
hugo-blog/
├── hugo.toml                 # 站点配置（baseURL / 菜单 / taxonomy / 高亮）
├── deploy.sh                 # 一键构建 + 发布脚本
├── content/                  # 内容（语言→框架 / 中间件→系列 两级结构）
│   ├── java/
│   │   ├── spring/           # Spring 源码解析 ×6
│   │   ├── springboot/       # Spring Boot 源码解析 ×7
│   │   └── springcloud/      # Spring Cloud 高并发实战 ×6
│   ├── python/{django,flask} # Python 框架 ×2
│   ├── golang/{gin,echo}     # Go 框架 ×2
│   ├── vue/{core,engineering}# Vue 3 ×2
│   └── middleware/          # 中间件源码连载
│       ├── redis/           # Redis 源码解析 ×7（系列收官）
│       ├── mysql/           # MySQL 源码解析 ×7（系列收官）
│       └── rocketmq/        # RocketMQ 源码解析 ×5（进行中）
│   ├── about/  archives/     # 关于 / 归档
├── themes/devnote/           # 自建主题（layouts / assets）
├── layouts/                  # 站点级模板覆盖（archives / index.json）
└── .github/workflows/        # GitHub Actions
```

---

<a id="-overview-english"></a>
## 🌍 Overview (English)

A **personal technical knowledge base** built with **Hugo** and hosted on **GitHub Pages**, containing **44 structured articles**. The content is organized as a learning path by *language → framework* and *middleware → source-code series* rather than scattered tips, with a strong focus on **Java backend source-code analysis**, **high-concurrency practice**, and middleware source-code series (**Redis ×7 and MySQL ×7 completed, RocketMQ in progress**).

> 🔗 **Live site:** https://maowj98.github.io/blog/

### 🗺️ Knowledge Map

| Stack | Track | # | Highlights | Link |
|:---:|:---|:---:|:---|:---|
| ☕ **Java** | Spring internals | 6 | IoC bootstrap, Bean lifecycle, circular dependency (3-level cache), AOP, transaction propagation | [open](https://maowj98.github.io/blog/java/spring/) |
| ☕ **Java** | Spring Boot internals | 7 | `run()` flow, auto-configuration, custom starter, embedded Tomcat, config binding, IDEA hot-reload plugin internals | [open](https://maowj98.github.io/blog/java/springboot/) |
| ☕ **Java** | Spring Cloud @ scale | 6 | Gateway tuning, Nacos capacity, Feign timeouts, Sentinel circuit-breaking, flash-sale design | [open](https://maowj98.github.io/blog/java/springcloud/) |
| 🐍 **Python** | Django / Flask | 2 | MTV + ORM + DRF; blueprints + request context + SQLAlchemy | [open](https://maowj98.github.io/blog/python/) |
| 🐹 **Go** | Gin / Echo | 2 | routing/middleware/binding; error-return design & framework comparison | [open](https://maowj98.github.io/blog/golang/) |
| 🖖 **Vue** | Vue 3 core / tooling | 2 | Proxy reactivity + Composition API; Router auth + Pinia + Vite | [open](https://maowj98.github.io/blog/vue/) |
| ⚡ **Middleware · Redis** | Source-code series | 7 | SDS memory design, dict incremental rehash, skiplist & zset, object system (type/encoding), event loop (ae.c), RDB/AOF persistence, replication (psync / repl_backlog / diskless); series completed | [open](https://maowj98.github.io/blog/middleware/redis/) |
| 🐬 **Middleware · MySQL** | Source-code series | 7 | A SQL statement's full call chain, the handler engine boundary, InnoDB page/tablespace worldview & buffer-pool LRU midpoint; B+tree lookup, `row_search_mvcc`, table-lookup cost, ICP / MRR / covering index; `trx_t`/ReadView visibility rules, version chains and RC/RR snapshot granularity; redo's pipeline, mtr page atomicity, checkpoint watermark & crash recovery, the 3-level `flush_log_at_trx_commit` RPO contract; binlog & two-phase commit, `ordered_commit` group commit, crash adjudication tree, the `sync_binlog` grid, ROW format & GTID; lock mode compatibility matrix, next-key/gap/insertion-intention locks as RR's phantom-read defense, the O(n) deadlock-detection storm and hotspot-row tuning; replication & HA — `Binlog_sender` pipeline, LOGICAL_CLOCK parallel replay, lossless AFTER_SYNC semi-sync, GTID set arithmetic and the automatic-failover trilemma; **series complete** | [open](https://maowj98.github.io/blog/middleware/mysql/) |
| 🔔 **Middleware · RocketMQ** | Source-code series | 5 | Storage overview — the contrarian bet of writing all queues into one CommitLog, the lock boundary of `asyncPutMessage` & SpinLock fallback, MappedFile mmap fixed-size segments & offset-naming, ConsumeQueue's 20-byte fixed-length index, async dispatch via ReputMessageService, IndexFile hash buckets, segment-granularity deletion pitfalls; flushing & replication — the `handleDiskFlush`/`handleHA` tails, `FlushRealTimeService` timed fsync vs `GroupCommitService` group-batching, transientStorePool, `HAService` pull-based replication & the `slaveAckOffset` state machine, the three `brokerRole` tiers & `FLUSH_SLAVE_TIMEOUT` degradation semantics, Dledger quorum, a five-row RPO contract table; consumer offsets — queueOffset as a *record index* not a byte position, the 5s async batch + oneway commit that makes duplicate consumption institutional, `resetOffsetByTime`'s binary search over ConsumeQueue & the storeTime semantics trap, silent `PULL_OFFSET_MOVED` repositioning, broadcast mode storing offsets client-side, a replay-vs-skip incident decision table; transactional messages — the half-message topic-swap trick ("invisible" means physically relocated), commit-as-republish & rollback tombstones forming a half/op diff-based reconciliation, mirroring InnoDB's prepared/binlog adjudication tree, the 60s `TransactionalMessageCheckService` polling & queue locks, the message-loss incident when check quota exhausts into forced rollback, mutual-exclusion boundaries with ordering/delay/broadcast, and 5.x Pop's in-place visibility flip; delay & scheduling — the "queue = delay level" disk time wheel turning time-ordering into write-order, `ScheduleMessageService`'s head-of-line scan with `delayOffset.json` cursors, the second write on dequeue and storeTime drift, why 4.x skipped the in-memory wheel (recovery cost) and 3.6+'s TimerWheel disk buckets, the `reconsumeTimes+3` exponential-backoff table, the orderly-consume queue-suspend special case, DLQ handoff and its operations trio; **in progress** | [open](https://maowj98.github.io/blog/middleware/rocketmq/) |

**44 articles total**, of which **19 are the Java track** — the flagship deep-dive content (13 source-code + 6 high-concurrency).

### ☕ Java Track 1: Spring / Spring Boot Internals (13)

Numbered series you can follow in order — each article explains the **method call chain**, not just API usage.

- **Spring**: `refresh()` 12 steps · Bean lifecycle & extension points · circular dependency & the necessity of the 3-level cache · AOP proxy creation & interception chain · `@Transactional` propagation & failure cases · IoC/DI/AOP fundamentals
- **Spring Boot**: `SpringApplication.run` full flow · auto-configuration from annotation to effect (incl. 2.7→3.x `imports` migration) · building a production custom starter · how embedded Tomcat boots · `Binder` & `@ConfigurationProperties`
- **Bonus**: `spring-hot-reload` IDEA plugin — motivation, incremental compilation and JDI HotSwap key source

### ☕ Java Track 2: Spring Cloud High-Concurrency in Practice (6)

Centered on **Spring Cloud Alibaba**, ordered by how traffic flows in. The finale stitches every component into a reference architecture battle-tested at Double-11 traffic scale.

1. Microservice architecture overview (Nacos / OpenFeign / Gateway / Sentinel)
2. **Gateway** concurrency architecture & tuning (Reactor model, 100K QPS layering)
3. **Nacos** registry/config center capacity & stability (AP/CP, push storms, long-polling)
4. **OpenFeign** timeout budget, connection reuse, retry amplification
5. **Sentinel** industrial-grade flow control (sliding window, hotspot params, adaptive protect)
6. **End-to-end flash-sale system** — traffic spike to eventual consistency (cache trio, stock deduction, MQ async, oversell prevention)

### ⚡ Redis Source-Code Series (7, follow by weight, completed)

From the lowest-level byte layout all the way to persistence and replication — one thread per article, each echoing the previous:

1. SDS — the memory design philosophy behind a string
2. dict incremental rehash — splitting one pause into ten thousand requests
3. Skiplist — why zset gave up the red-black tree
4. Object system — a lifetime of freedom from splitting type and encoding
5. Event loop — the single-threaded empire built on 1500 lines of ae.c
6. Persistence — fork, fsync, and a negotiation with the disk
7. Replication — psync, the ring buffer, and "replication is not backup" (series finale)

### 🐬 MySQL Internals Series (7, follow by weight, series complete)

Same dependency-expansion order as the Redis series: establish the call chain and the smallest storage unit first, then zoom into indexes, transactions, logs and locks.

1. A SQL statement's full call chain and the InnoDB page/tablespace worldview (overview: `do_command` → `mysql_parse` → `JOIN::optimize` → `handler` → `row_search_mvcc` → `buf_page_get_gen`)
2. B+tree indexes, `row_search_mvcc` and the real cost of table lookup (clustered vs secondary index, slot-directory binary search, ICP / MRR / covering index, page splits & write amplification)
3. Transactions & MVCC — ReadView visibility rules, version chains, and when snapshot reads really lock (`trx_t` lazy start, the 4-tuple check, `trx_undo_prev_version_build`, RC/RR `view_open` split, semi-consistent read)
4. Redo, checkpoint & crash recovery — WAL as a negotiation with the disk (log_writer/flusher/notifier pipeline & group commit, ring-buffer stall when log_buffer fills, mtr page-level atomicity, checkpoint watermark vs RTO, analyze/redo/undo recovery phases, the 3-level `flush_log_at_trx_commit` RPO contract, undo tablespaces & purge)
5. Binlog & two-phase commit — the marriage negotiation between two logs (redo vs binlog division, `ordered_commit`'s flush/sync/commit pipeline & group commit, the crash adjudication tree "binlog decides", the `sync_binlog` × `trx_commit` grid, ROW/STATEMENT/MIXED code split, rotation/purge & GTID)
6. Locks & deadlock detection — the world gap locks hold up and the O(n) storm (lock-mode compatibility matrix & intention locks, next-key/gap/insertion-intention locks as RR's phantom defense, the `lock_check_dup` deadlock template, `DeadlockDetector` wait-graph storm on hotspot rows, `deadlock_detect=OFF` + short timeout trade-off, semi-consistent read payoff, deadlock-log reading order)
7. Replication & HA — the IO thread, the SQL thread, and the second the master dies (`Binlog_sender` dump pipeline, relay log as recursive WAL, LOGICAL_CLOCK turning lock waits into a parallel-replay dependency graph, AFTER_SYNC vs BEFORE_SYNC as the RPO boundary, GTID set arithmetic & self-healing failover positions, the automatic-failover trilemma & MGR — series finale)
- Next series: RocketMQ internals (see the in-progress series below)

### 🔔 RocketMQ Source-Code Series (in progress, follow by weight)

Same dependency-expansion numbering as the Redis / MySQL series: establish the storage skeleton first, then zoom into durability, consumption progress, transactions and HA.

1. Message storage — the big bet of writing every queue into one CommitLog (the global-lock boundary of `asyncPutMessage` & SpinLock fallback, MappedFile mmap fixed-size segments & offset-naming, BLANK alignment & magic-based recovery, ConsumeQueue's 20-byte fixed-length index, ReputMessageService async dispatch & `DispatchBehindBytes`, IndexFile hash buckets, segment-granularity deletion pitfalls)
2. Flushing & replication — sync double-write, async copy, and the RPO red line (the `handleDiskFlush`/`handleHA` tails & three persistence layers, `FlushRealTimeService` full-scan fsync pitfalls, `GroupCommitService` double-list swap group-batching (the redo-pipeline recursion from the MySQL series), SYNC_FLUSH propagating disk tail-latency into the processor pool, `HAService` pull-based replication & `slaveAckOffset`, the `TRANSIENT/RUNNING/SUSPEND` state machine vs the retention window, `FLUSH_SLAVE_TIMEOUT` as "RPO unmet" not "write failed", Dledger quorum, a five-row RPO contract table)
3. Consumer offsets — commit paths, binary-search resets, and replaying an incident (queueOffset as a record index with O(1) arithmetic addressing, the 5s async batch + oneway commit making duplicate consumption part of the contract, full-rewrite `consumerOffset.json`, the offset table as first-class master-slave metadata, `resetOffsetByTime`'s two-level binary search & the storeTime-vs-event-time trap, silent `PULL_OFFSET_MOVED` repositioning needing client-side alarms, the three-question replay decision framework, broadcast mode's `LocalFileOffsetStore` costs, a nod to 5.x Pop mode)
4. Transactional messages — half-messages, check-back, and the message-queue twin of the 2PC adjudication tree (the "eventually visible, not atomically committed" contract, the topic-swap trick where invisibility = physical relocation, commit-as-republish & rollback tombstones as a half/op append-only diff, its mirror image of InnoDB's prepared/binlog crash adjudication, 60s check polling with queue locks, the forced-rollback message-loss incident and the transaction-registry-table fix, mutual exclusion with ordering/delay/broadcast, and 5.x Pop's in-place visibility flip as architectural convergence)
5. Delay & scheduling — the SCHEDULE_TOPIC disk time wheel and the retry backoff contract (queue-per-delay-level turning time-ordering into write-ordering, `ScheduleMessageService` head-of-line scanning with `delayOffset.json` record-index cursors, the second write on dequeue & storeTime coordinate-system drift, why 4.x rejected the in-memory wheel on recovery cost and 3.6+'s TimerWheel append-only buckets, the `reconsumeTimes+3` backoff table starting at 10s capped at 2h, the orderly mode's `SUSPEND_CURRENT_QUEUE` special case, `maxReconsumeTimes` exhaustion handing over to `%DLQ%` and its operations trio)
- Planned order: Dledger HA & NameServer routing (series finale)

### 🛠️ Tech Stack & Features

- **Framework**: Hugo v0.170 extended (built in < 100ms)
- **Theme**: custom `devnote` (glassmorphism + neon gradients + animated timeline), **zero CDN dependency**
- **Features**: 🌓 dark/light mode · 🔍 offline full-text search · 📑 sticky TOC with scroll-spy · 📊 reading progress · 📋 one-click code copy · 🗓️ dual-view archive timeline · 🏷️ tags/categories · 📡 RSS · 🔗 legacy-link redirects via aliases
- **Deploy**: GitHub Pages (`gh-pages` branch) via one-click `deploy.sh`

### 🚀 Local Development

```bash
# 安装 Hugo (macOS) / Install Hugo
brew install hugo

# 本地预览 / Local preview
cd hugo-blog && hugo server -D

# 一键发布 / One-click publish
./deploy.sh
```

---

<div align="center">

**如果这个项目对你有帮助，欢迎点亮一颗 ⭐ Star！**
**If you find it useful, a ⭐ Star is greatly appreciated!**

Made with Hugo · Hosted on GitHub Pages · © 2026 Maowj98

</div>
