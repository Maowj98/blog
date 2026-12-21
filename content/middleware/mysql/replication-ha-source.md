---
aliases: ["/mysql/replication-ha-source/"]
weight: 7
title: "MySQL 源码解析（七）：复制与高可用——IO线程、SQL线程与主库断电那一秒"
date: 2026-12-21 21:55:00
description: "MySQL 复制链路的源码拆解：Binlog_sender 的 dump 线程怎么读 binlog、IO 线程 relay log 落盘与 SQL 线程事件回放的两段解耦、半同步 BEFORE_SYNC 与 AFTER_SYNC 在源码里的等待点差异与丢数据边界、LOGICAL_CLOCK 并行回放如何把第 6 篇的锁关系直接翻译成依赖图、GTID 集合运算与主从切换的位点自愈、以及自动 failover 的脑裂代价与仲裁设计——MySQL 源码系列收官。"
categories: [MySQL]
tags: [MySQL, 源码解析, 复制, 半同步, LOGICAL_CLOCK, GTID, 高可用, failover]
---

## 一、复制是第 5 篇那笔「承诺」的兑现

前六篇把单机世界闭环了。但第 5 篇写两阶段提交时反复强调的那句话——「binlog 的价值取决于链路上有没有第二副本」——还没有兑现。这一篇把这条链路打开：binlog 怎么被读出来、怎么在远端重放、RPO 在多副本下到底能压到多少、以及主库断电那一秒系统的每一个设计选择。复制没有新的魔法，它把前面六篇的东西全部用了一遍：**读的是第 5 篇的日志，重放时付的是第 6 篇的锁账，一致性用的是第 3 篇的 MVCC 快照。**

先建立一个容易忽略的认知：MySQL 复制在源码里是**三个独立线程的流水线**，不是一个事务的延续。主库 `Binlog_sender`（dump 线程）、从库 IO 线程、从库 SQL 线程，各自有各自的生命周期和故障模式。所有「延迟」「丢数据」「不一致」的问题，都要先定位到这三段里的哪一段。

## 二、主库侧：Binlog_sender 与 dump 线程

`CHANGE MASTER TO` 之后，从库发起注册，主库为每个从库起一个 `Binlog_sender::run()`（`sql/rpl_binlog_sender.cc`）。它本质上是一个**基于文件偏移的流式读取器**：从指定的 binlog 文件 + pos（或 GTID 集合，源码里先做集合运算找出「对方缺哪些事务」再定位到文件偏移）开始，循环 `read_event()` → 网络发送。没有特别算法，但生产上必须盯的统计都在这里：`Threads_running` 之外，`SHOW MASTER STATUS` 与 `SHOW SLAVE HOSTS`（需要 `report_host`）对应源码里 `slave_list` 的注册表。

值得架构师注意的有两点。其一，**dump 线程读 binlog 走的是 OS page cache**，如果主库刚重启、缓存冷，追一个大位点的从库会把磁盘 I/O 拉起来——「新搭的从库全量恢复后首次同步拖垮主库」的事故路径。其二，binlog 的 purge 策略（`expire_logs_days`/`binlog_expire_logs_seconds`）与从库延迟是一对死结：延迟超过保留窗口，复制断裂，只能重建。第 5 篇讲轮转时说 purge 只看备份和从库位点，源码里就是 `purge_source` 对 `slave_list` 最小位置的检查——**保留窗口就是给最慢的从库留的活命时间**。

## 三、从库侧：IO 线程落盘、SQL 线程回放

从库 IO 线程（`Handle_slave_io.cc`）做的事极简：收事件、写 relay log、更新 `master_info` 位点。SQL 线程（`Handle_slave_sql.cc` → `exec_relay_log_event()`）从 relay log 读事件重放。**relay log 这一层中转的存在**常常被问「为什么不直接执行」——答案是故障恢复的持久化边界：IO 线程收到的东西必须先落盘才算「收到了」，否则从库 crash 后无法回答「我到底同步到哪了」。这是和第 4 篇 redo 完全相同的 WAL 哲学在复制链路里的递归出现：**任何一段异步管道，都要在自己的持久化边界上先记账再承诺。**

两条延时的账要分开算：`Seconds_Behind_Master`（从库 SQL 线程相对 IO 线程已收位点的回放差，源码里是事件 timestamp 与 `unix_timestamp()` 之差）只反映 SQL 段；网络与 IO 段的延迟要靠主从 binlog/relay log 位点对比。线上「`Seconds_Behind_Master` 是 0 但数据确实旧」的怪象，九成是 IO 线程本身断了或卡在 DDL——SQL 线程等一把元数据锁（`lock_wait_timeout`，第 6 篇提过的那把表级锁），回放队列停住，而它汇报的是「已完成事件」的时间戳。

## 四、单线程回放的墙与 LOGICAL_CLOCK：把第 6 篇的锁关系变成依赖图

复制性能的历史主线就是 SQL 线程的串行化：从库**一台机器重放主库全集群的写**，主库多分片高并发，从库必然追不上。早期 `slave_parallel_workers` 按库分区（`MOD(db_name, N)` hash），无多库的业务完全没用。真正的转折是 `LOGICAL_CLOCK`：主库在写 binlog 时给每个事务打一个「组提交时间戳」——直接复用第 5 篇 `ordered_commit` 的三段流水线：同一个 flush/sync stage 里的事务，天然就是**互不持锁冲突**的（有冲突早就在第 6 篇的 `lock_has_to_wait` 里排队了，不可能同时走完 stage）。同组事务可以并行回放，组间用 barrier 隔开。

这是本系列最漂亮的一次伏笔回收：**第 6 篇的锁等待关系，在第 5 篇的组提交时间戳里被免费编码成了并行度**。主库并发越高、热点越少，组越大，从库并行度越高。8.0.27 的 `TRANSACTION_ORDER` 更进一步取消 barrier，靠从库端的依赖追踪细化调度，逻辑同 Kafka 从「按 key 分区」到「事务内乱序提交」的演化。但要清醒：并行回放的正确性兜底在「锁兼容性」上，凡是绕过 `lock_sys` 的变更（外键检查关闭、`innodb_force_recovery`、部分 DDL 的 atomic 边界）都会让依赖图失真——**并行复制的坑从来不在调度器，在依赖判据的前提被动摇**。

## 五、半同步：BEFORE_SYNC 与 AFTER_SYNC 的等待点，就是 RPO 的分界线

第 5 篇九宫格的最后一行——「链路上有没有第二副本」——由半同步回答。插件（`plugin/semisync/`）的源码结构极简：在 `ordered_commit` 的 sync stage 之后、commit stage 之前插一个等待点，`Repl_semisync::master_wait_for_reply()` 阻塞直到收到 N 个从库的 ACK（`rpl_semi_sync_master_wait_for_slave_count`）。但**插入位置有两个选项，数据语义完全不同**：

- `AFTER_SYNC`（lossless，8.0 默认）：引擎 commit **之前**等 ACK。从库没确认，本事务就不提交，客户端拿不到成功。主库 crash 时未 ACK 的事务在从库重放、回滚干净——RPO=0 在「至少一个从库落盘」的意义上成立。
- `BEFORE_SYNC`（lossy，历史默认）：引擎 commit **之后**、返回客户端之前才等。主库拿到 ACK 前 crash，事务已在本地存储引擎提交、但 binlog 未同步——重启后这个事务还在，从库没有，切换即丢；更糟的是残留事务可能与新主已提交内容冲突，出现「双写脑裂数据」。

我带团队时要求把这个表贴在售卖区 DB 的巡检页上：**`AFTER_SYNC` 的「无丢」只覆盖主库本机 crash，不覆盖「ACK 后两个副本同时灭」（机房级）；且 `rpl_semi_sync_master_timeout`（默认 10 秒）一到自动降级异步——降级瞬间 RPO 合同作废**。评审高可用方案时必须追问：超时降级后的告警在哪里？降级多久算事故？这是典型的「机制给了你以为的保证，参数又悄悄收回」。

## 六、GTID 与主从切换：位点自愈的本质是集合运算

传统复制靠 (file, pos) 对账，切换/重建时要人工找位点，找错就是重复执行或空洞。GTID（`gtid_state.cc`）把位点升维成**事务编号集合**：每个事务一个 `server_uuid:gid`，全局单调。源码里所有麻烦事都变成集合运算：从库算 `gtid_subtract(主库集合, 自己的执行集合)` 得到差集交给 dump 线程；`gtid_executed` 持久化在 `mysql.gtid_executed` 表 + binlog 的 Previous_gtids/ Gtid_log_event 里，crash 重启后重建不丢。**位点从「日志中的坐标」变成「事务的身份」，复制拓扑从「一条管道」变成「可任意重连的集合差」**——MHA/Orchestrator 秒级切换的自动化基础就是这套运算：新主确定后，其余从库 `CHANGE MASTER TO` 指过去，缺的集合同步、多的集合报错，不再需要人。

代价也真实：`enforce_gtid_consistency` 下 CREATE TABLE ... SELECT、`ASYNCHRONOUS_COMMIT` 类事务边界受限（GTID 要求一个事务一个编号，DDL 的隐式提交破坏了原子性）；多源复制和环形的集合合并语义（`gtid_mode=ON` 才允许自动冲突检测）都要在设计拓扑时先想清楚。

## 七、主库断电那一秒：自动 failover 的三角债

架构课里最简单的一张图（VIP 漂移/DNS 切换）背后是分布式系统最难的三笔账：

1. **误判**：网络分区不等于宕机。MHA/Orchestrator 都要仲裁（多数从库视角 + SSH 直连探活兜底），判错方向比不切更糟——把一个活着的主踢掉，等于主动制造双主。
2. **丢数据**：切之前必须确认所有从库里谁的数据最全（对比 `gtid_executed` 集合的包含关系），半同步未 ACK 的部分、异步的滞后尾巴，都要么接受丢、要么等追。源码给的答案是「先补 relay log 再升主」（MHA 的 differential relay log 应用），但**追不上就是追不上**——这是 RPO 合同在事故现场被强制执行。
3. **旧主回归**：被踢掉的老主若网络恢复后仍带写入能力，必须保证它进不了新拓扑（STONITH：fence 掉或强制 `read_only`+`super_read_only`——第 6 篇说过 `super_read_only` 的源码入口就是拒绝一切更新的权限检查）。MGR（Group Replication）把这三笔账全部交给 xcom/Paxos 层：事务认证基于**全局证书 + 冲突检测（writeset）**，多数派确认才算提交——本质是把本系列第 5、6 篇的两阶段提交与锁兼容矩阵搬到了共识协议之上，代价是单事务提交路径多了两轮网络往返，延迟以 RTT 计。

所以我的评审口径一直没变：**自动 failover 不是数据库功能，是产品承诺**。它要求你同时回答 RPO 损失预算、脑裂处置预案（业务幂等能否吸收双写）、以及切换期间写入排队的应用侧超时设计。答不出这三题，宁可把切换做成半自动：工具发现、人确认、再执行。

## 八、系列收官：单机四账与分布式一账

七篇走完，InnoDB/MySQL 的知识可以收进一张表：

- **读**（第 2、3 篇）：B+树定位 + MVCC 快照，读不加锁的代价是版本链与 purge；
- **写**（第 4 篇）：redo WAL 把随机写摊成顺序写，checkpoint 水位决定恢复时间；
- **承诺**（第 5 篇）：两阶段提交裁决两份日志的关系，组提交决定吞吐；
- **并发**（第 6 篇）：锁是隔离级别的全部账单，gap 与死锁检测是它的两个利息表；
- **复制**（本篇）：以上一切在第二个副本上重演，加上一套以时间戳/GTID/共识为货币的故障经济学。

一线做技术管理这些年，我越来越确信：MySQL 的高可用事故，九成不是数据库 bug，是**合同写错**——RPO/RTO 没和业务对齐、降级路径没演练、热点行用参数硬扛。参数是工程，合同是架构。

下一个系列开 **RocketMQ 源码**：消息存储的 CommitLog 为什么反范式、刷盘与主从同步怎么再次回答本篇第 5 节的 RPO 问题、事务消息与半消息的「两阶段」又是如何重演第 5 篇的裁决树。同一个世界，换一套源码，把账再算一遍。
