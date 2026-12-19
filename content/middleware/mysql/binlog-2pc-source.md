---
aliases: ["/mysql/binlog-2pc-source/"]
weight: 5
title: "MySQL 源码解析（五）：binlog 与两阶段提交——两份日志之间的那场婚姻谈判"
date: 2026-12-19 21:52:00
description: "为什么 MySQL 非要有 redo 和 binlog 两份日志：Server 层与引擎层的历史割裂、XA 两阶段提交在 InnoDB 里的精简实现（prepare 不写 fsync 到磁盘的两阶段）、ordered_commit 的 flush/fync/commit 三级流水线与组提交、binlog 三种格式（ROW/STATEMENT/MIXED）在源码里的分岔点、崩溃时以 binlog 为准的裁决树、sync_binlog 与 flush_log_at_trx_commit 的九宫格、以及 max_binlog_size 切换与 GTID 为复制铺的路。"
categories: [MySQL]
tags: [MySQL, 源码解析, binlog, 两阶段提交, 组提交, ordered_commit, GTID, 复制]
---

## 一、两份日志，一场历史遗留的婚姻

上一篇讲完 redo，读者最常问的问题就一个：**redo 已经能保证单机 crash-safe 了，为什么还要 binlog？**

标准答案是「redo 是给 InnoDB 用的物理日志，binlog 是给整个 MySQL 生态用的逻辑日志」——这话对，但没讲到点子上。真正的原因是历史：binlog 早于 InnoDB 存在， replication 靠它做了十年；InnoDB 作为可插拔引擎进场时（pluggable storage engine 架构），Server 层**不可能废弃**已经承载全部下游生态（复制、订阅、回档、审计）的 binlog。于是 MySQL 选择了最麻烦也最现实的路：两份日志并存，谁也不能不写，中间用**两阶段提交**缝合。

这个架构决策值得每个做系统的人反复咀嚼：**当新存储与既有协议栈无法收敛成一份真相时，你得到的不是二选一的优雅，而是「两份日志 + 一个裁决协议」的婚姻**。后面你会看到，这场婚姻的全部离婚成本，都写在了崩溃恢复的裁决树里。

两份日志的分工必须先在源码层面钉死：

| | redo log | binlog |
|:---|:---|:---|
| 归属层 | InnoDB 引擎层（`log0*.cc`） | Server 层（`binlog.cc`） |
| 内容 | 物理页修改（某页某偏移 X→Y） | 逻辑事件（行变更/语句/事务边界） |
| 写入方式 | 环形覆盖写 | 追加写，永不覆写 |
| 用途 | 崩溃恢复 | 复制、数据回档、CDC（Canal/Debezium） |
| 谁看得懂 | 只有 InnoDB | 所有下游 |

## 二、一次提交的完整时间线

以 `binlog_order_commits=ON`（默认）和一个 UPDATE 事务为例，源码主干在 `MYSQL_BIN_LOG::ordered_commit()`（`binlog.cc`），事务线程在 `ha_commit_low()` 里先进入引擎侧 prepare：

```cpp
/* 简化：innobase_xa_prepare() → trx_prepare_for_mysql() */
trx->state = TRX_PREPARED;          /* redo 里写一条 prepare 记录 */
/* 注意：此处不 fsync，等 binlog 一起刷 */

/* 回到 Server 层 ordered_commit()，三级流水线： */
flush_stage:  把本事务的 binlog cache 写入 binlog 文件（OS page cache）
sync_stage:   按 sync_binlog 策略对 binlog 执行 fsync
commit_stage: 回到引擎 ha_commit_low → trx_commit_in_memory，
              redo 打 commit 记录，释放锁、归还事务号
```

三个设计细节，全是踩过坑的人才会注意的：

1. **redo 的 prepare 记录随 redo 自身的刷盘策略走**，并不单独 fsync——这意味着「prepare 已落盘」不是个可靠的可观测状态，裁决必须靠扫描时重放，而不是靠某个位点。
2. **每个事务在开始修改前，语句级就会把 binlog 攒进线程私有的 binlog cache**（`thd->get_bin_log_cache()`）。大事务的全部后果在这里埋下：cache 超过 `binlog_cache_size` 落临时文件、commit 时整块刷出——**一个 10GB 的 DELETE 会让所有并发提交在 sync_stage 排队陪葬**，这就是`binlog_order_commits` 下「一条大事务卡死全库提交」事故的源码解释。
3. **锁在 commit_stage 才释放**，也就是说 prepare 完成到 commit 完成之间存在一个「事务已注定成功但锁还没放」的窗口。高并发热点行更新时，这个窗口直接进你的 TPS。

## 三、崩溃裁决树：以 binlog 为准

两阶段提交要回答的唯一问题是：**crash 恰好发生在中间某步，这个事务算提交还是算回滚？** InnoDB 启动时 `innodb_boot_impl` 扫描 redo，对处于 PREPARED 状态的事务逐一拿它的 XID 去 binlog 里对账（`relay_log_recovery` / `xide_recover` 路径，`binlog.cc` 的 `Xid_log_event::thds_eager_apply` 与 recovery 分支）：

```
redo 有 prepare，binlog 有完整 XID event  → 提交（binlog 已可能被下游消费，必须兑现）
redo 有 prepare，binlog 无对应 XID event  → 回滚（binlog 是对外承诺，没许过诺就不算数）
```

裁决原则一句话：**binlog 是对外界的承诺凭证，凡是可能已经被复制/CDC 消费的，必须生效**。这也回答了面试常考的一半：为什么不是以 redo 为准——因为 redo 只管本机页的完整性，而 binlog 一旦写出就不再只属于这台机器。

由此有一个必须记住的工程红线：**主库 crash 恢复后，从库/订阅端可能比主库「多」一点或「少」一点**——`sync_binlog` 与 `innodb_flush_log_at_trx_commit` 不一致时，主库认为已提交的事务 binlog 可能缺失（下游没收到），或者反过来 binlog 有但主库回滚了（下游收到一个主库不存在的事务，只能靠从库 `sql_mode` 或幂等回放消化）。所以下面这组九宫格不是背诵题，是**数据一致性责任的分配表**。

## 四、sync_binlog × flush_log_at_trx_commit：九宫格只有一格是承诺

| | `trx_commit=1`（每次 fsync redo） | `trx_commit=2` | `trx_commit=0` |
|:---|:---:|:---:|:---:|
| `sync_binlog=1` | 双方都不丢（**唯一真 ACID 格**） | 断电丢 binlog→按裁决树回滚，一致性保、丢已确认事务 | 同左，且 redo 也丢 |
| `sync_binlog=0` | 断电丢秒级 binlog（主从可能都丢） | 丢秒级 | 丢秒级 |
| `sync_binlog=N` | fsync 摊薄 N 倍，断电丢 ≤N 个 | — | — |

评审里我只看两件事：**这一格丢的数据，链路上有没有第二份**（半同步的 AFTER_SYNC 等从库 ACK 再回客户端，恰好把「主库 binlog 丢」这个格子补上——这就是「-lossless semi-sync」的卖点，也是它比异步复制慢一个 RTT 的全部原因）；**以及丢的时候你还拿什么对账**（binlog 丢了，CDC 位点、回档、审计全部断链）。

## 五、组提交双流水线：把两 fsync 合成一 fsync

如果每个事务都独立走「redo fsync + binlog fsync」，提交延迟 = 两次磁盘往返，TPS 被钉死。`ordered_commit` 的解法是**队列化解耦 + 三段流水线**：leader 线程把队列里攒下的一批事务**一次性 flush、一次性 fsync、一次性依次提交**——几百个事务共享一次 binlog fsync；redo 侧由第 4 篇的三线程流水线同样组批。**两次 fsync 没有消失，只是被摊平了**，这是所有「合批」设计的共同真相：延迟换吞吐，P99 会变差（leader 掉电时整批陪葬）。

三段之间用条件变量交接（`update_binlog_end_pos_after_sync` 唤醒下游），这带来一个精妙的顺序保证：**binlog 的写入顺序 = 事务提交顺序 = 从库回放顺序**（`binlog_order_commits=ON` 时）。关掉它（8.0 某些组场景）吞吐能再涨，代价是 binlog 顺序与提交顺序解耦，依赖「提交顺序」的旁路逻辑要重新审计——线上很少有人知道这个参数还能关，更很少有人评估过关掉它的后果。

8.0.20+ 引入 **binlog group parallel**（`binlog_parallel_flush`），同组事务的 commit_stage 可以并行跑引擎提交；这延续了第 4 篇 8.0.30 redo 流水线合并的同一方向：**Server 层和引擎层都在从「集中线程组批」转向「把 IO 摊给并发者 + 减少握手」**。存储硬件在变（NVMe 的并发深度远大于机械盘），十年前「集中 fsync 线程最优」的假设正在被逐条推翻——这是读源码时要带的时代感。

## 六、三种格式在源码里的分岔点

binlog 的格式决定「事件里写什么」，分岔在语句执行路径而非提交路径：

- **STATEMENT**：写原始 SQL + 依赖 `timestamp`/`last_insert_id` 等上下文。省 IO，但 `NOW()`、`UUID()`、`LIMIT` 无 `ORDER BY` 的更新、`INSERT ... SELECT` 并发间隙——都在从库回放时制造**主从不一致**（这正是当年我们被 ROW 前身的 STATEMENT 坑过整晚数据订正的原因）。
- **ROW**：写变更前/后的行镜像（`Write_rows_log_event`/`Update_rows_log_event`）。体积大（一次全表 UPDATE 就是一次全表搬运）、但回放确定。`binlog_row_image=FULL`（默认）连没改的列也带上，**大字段表的全列更新事故**（一次 UPDATE 把 binlog 打出几百 G，从库追不上、OSS 上传告警）都源于此，可改 `MINIMAL` 但会破坏 flashback 工具（它需要完整前镜像）。
- **MIXED**：语句含不确定性函数时**自动切 ROW**（`binlog_stmt_can_use_row_format()` 在 `Query_log_event` 写之前逐条判定）——看似两全，实则让「主从一致性」变成运行时概率事件，核心库不要用。

架构建议：ROW + `binlog_row_image=MINIMAL`（若无 flashback 需求）+ `binlog_transaction_compression=ON`（8.0.20+，zstd 压缩事务体，实测大事务 binlog 体积降 60–80%，代价是 CPU 与下游解析兼容性，CDC 工具链要先验证支持）。

## 七、binlog 的生命周期与 GTID 铺的路

binlog 是追加文件，`max_binlog_size`（默认 1G）写满切换新文件，事务**不跨文件**（当前文件剩余空间不足时提前轮转）；`binlog_expire_logs_seconds`（默认 30 天）+ `PURGE BINARY LOGS` 控制保留——注意「从库还没消费完就被 purge」是复制断链第一杀手，生产上应该由 `show slave status` 的 `Relay_Master_Log_File` 与备份策略共同兜底。

8.0 起 `server_uuid` + GTID（`gtid_mode=ON`）让每个事务带全局唯一编号。它的真正价值不是「不用找 binlog 位点」这种表面便利，而是**把「事务是否已执行」变成集合运算**（`gtid_purged ⊆ gtid_executed`），让主从切换、级联复制、双向复制环路检测（跳过自己产生事件）从「玄学对位点」变成可证明的语义——第 6 篇讲复制拓扑时展开。

## 八、架构师视角的几条启示

1. **「两份日志」是演进型系统的宿命**，不是 InnoDB 的独特设计。你司网关双写 ES + MySQL、事件溯源写 Kafka + 状态库，本质都是同一个问题：两份真相如何裁决。答案也永远是同一句——**定义哪份是承诺凭证，崩溃时向它收敛**。
2. **fsync 是预算，不是技术细节**。任何「每次提交都同步刷盘」的方案，先算 IOPS 预算（云上通用 SSD 稳定 fsync 常只有几百/秒）；组批、流水线和 `sync_binlog=N` 都只是把这笔账分摊给不同的风险敞口。
3. **大事务是共享管线的爆炸半径**。binlog cache、redo log_buffer、group commit 队列——所有「合批」优化都让无辜者为肇事者陪葬。监控里盯「单事务 binlog 字节数」和「group 队列长度」，比盯 QPS 更早发现雪崩前夜。
4. **一致性责任要用参数表达**。`1/1` 格是「本机不丢」，`1/1+半同步 AFTER_SYNC` 才是「单机故障不丢」。评审新系统时要求每个存储组件都交出一张类似上表的「参数 × 故障域 × 丢多少」矩阵，写不出这张表的组件不许进核心链路。
5. **读源码时留意「谁在等谁」**。本系列的 MVCC 篇讲读路径的等待（锁与半一致读），这篇讲写路径的等待（三段流水线的条件变量）。一个引擎的行为特征，一半是算法，另一半就是这些等待点的排队论。

## 九、下一篇

两阶段提交讲完，写路径的单机与「对外承诺」部分已经闭环。第 6 篇《锁与死锁检测》回到并发控制：`lock0lock.cc` 的行锁模式与 gap lock 如何撑起 RR 的幻读防线、`innodb_deadlock_detect` 的 O(n) 等待图检测在热点行上如何变成风暴、以及第 3 篇「半一致读」留下的所有伏笔在那里统一回收——本篇的提交时序（锁在 commit_stage 才释放）正是那场戏的舞台。复制（第 7 篇收官：三种 ACK 模型、LOGICAL_CLOCK 并行回放、主库断电那一秒丢在哪一环）压轴，因为理解「丢什么」需要先懂锁与提交。
