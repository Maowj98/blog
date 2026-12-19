---
aliases: ["/mysql/redo-crash-recovery-source/"]
weight: 4
title: "MySQL 源码解析（四）：redo、checkpoint 与崩溃恢复——WAL 是一场对磁盘的谈判"
date: 2026-12-19 10:18:00
description: "接续前三篇的存储与事务坐标，正面拆解 InnoDB 的 WAL 闭环：log_writer/log_flusher/log_notifier 三线程流水线与 log_buffer 组批；LSN、checkpoint 水位如何决定崩溃后的回放量；mtr _mini-transaction_给页原子性画的边界；innodb_flush_log_at_trx_commit 三档背后的 RPO 合同；undo 表空间、回滚段与 crash-safe 的真正含义。"
categories: [MySQL]
tags: [MySQL, 源码解析, InnoDB, redo, WAL, checkpoint, crash recovery, undo, mtr]
---

## 一、为什么必须先谈这条流水线

第 1 篇结尾我留过一句话：InnoDB 的一切写路径最终都会落到「改页」或「记日志」这两个动作上，而性能与可靠性的全部矛盾，就在这两者的**先后顺序**里。

把矛盾摊开：一次 UPDATE 要改的页可能散落在表空间各处，随机写 16KB 页在机械盘上是毫秒级、在云上通用 SSD 上也经常是几十微秒还带毛刺；而事务每秒可能产生几千次这样的修改。如果坚持「改完页再提交」，TPS 会被随机 IOPS 钉死在几百。数据库的解法只有一种——**把随机改写成顺序写**：先顺序追加一条 redo（"某页某偏移从 X 改成 Y"），提交即完成；脏页留在缓冲池，晚点再找机会落盘。这就是 WAL（Write-Ahead Logging）。

但 WAL 只是把账欠下了，没把账消掉。于是整个 InnoDB 日志子系统就是在回答三个问题：**欠账怎么记得又快又不出错（log_buffer 与组批）、什么时候还（checkpoint 与脏页刷盘）、如果人死了账怎么对回来（崩溃恢复）**。这一篇按这三问展开。

## 二、log_buffer 与三线程流水线：一次提交的三段路

redo 的写入在 8.0.30 之前是一条经典的三线程流水线（`log0log.cc` / `log0write.cc`），每个 commit 要依次敲三次门铃：

```cpp
/* 简化：trx_commit_complete_for_mysql → 等待这三步 */
log_writer:  把 log_buffer 里的记录 append 到 os_redo_file（write，不 fsync）
log_flusher: 对 redo 文件执行 fsync（真正把数据压进磁盘）
log_notifier: 更新已落盘位点，唤醒「等自己这条 LSN 落盘」的事务线程
```

事务线程提交时只干一件事：往 `log_buffer` 里写入自己的 MTR_LOG 记录，拿到一个**结束 LSN**，然后挂到等待队列上睡下。三个后台线程把「写」和「刷」解耦后，最关键的收益是**组批（group commit）**：高并发下攒一批日志一次 fsync，几百个事务共享同一次磁盘旋转或一次 PCIe 往返。这就是为什么单机 MySQL 的 redo fsync 次数远小于事务数——你在 iostat 里看到的 w/s 撑不住你的 TPS，恰恰证明组批在工作。

8.0.30 之后红黑树式的多流水线合并成单一 `log_checkpointer` + 提交线程自己写的模式，方向反过来：**减少线程间握手，把延迟摊给并发提交者**。架构上值得记住的是这个取舍：三线程流水线吞吐平稳但延迟由最慢一段决定；合并流水线延迟更可控，但突发流量下写放大会直接砸在业务线程上。没有银弹，只有你更在乎 P99 还是均值。

还有一个极易被忽略的细节：`log_buffer` 是环形缓冲，**写满即全库停写**。线上「数据库突然卡死几十秒、错误日志出现 `log buffer full`」的事故，几乎都是 redo 推进速度超过落盘速度——刷脏 IO 被打满、或云盘限流。这时加 `innodb_log_buffer_size` 只是止痛，病根在落盘侧。

## 三、mtr：页的原子性边界

redo 记录不是以「SQL 语句」为单位写的，而是以 **mini-transaction（mtr）** 为单位。第 2 篇里 `btr_page_split_and_insert` 一次页分裂要同时改三四个页，这些页上的每一个物理改动——改一个 slot、挪一条记录、调一个 next_page——都是一个 mtr：

```cpp
mtr_start(&mtr);
btr_page_split_and_insert(..., &mtr);  /* 内部多次 mlog_write_ulint/写 redo */
mtr_commit(&mtr);  /* 这一步才把整个 mtr 的日志塞进 log_buffer */
```

mtr 锁住的是**页级别**（fil_page 的 rw-lock），它保证的是：崩溃恢复后，任何一个页要么带着这次修改的全部痕迹、要么完全没有——不存在「slot 加了但记录没挪」的半吊子页。一次 SQL 事务会包含成百上千个 mtr，事务级原子性由 undo 负责（第 3 篇），页级原子性由 mtr 负责。**两层原子、两套机制**，这是读 InnoDB 源码时最容易混淆的一点。

## 四、checkpoint：欠账的水位线

redo 是顺序追加的环形文件（ib_logfile1/2 循环复用），新问题来了：**什么时候允许覆盖旧 redo？** 答案必须保证：从被覆盖的位置恢复时，所有需要重放的修改都已落盘。这就是 checkpoint 的职责。

InnoDB 维护一个 checkpoint LSN：所有 LSN 小于它的修改，对应的脏页都已写入表空间。恢复时只需从 checkpoint 开始向后扫 redo。于是有两个工程上的死结：

1. **checkpoint 落后太多** → 崩溃后回放量巨大。我见过最惨的一次：实例 crash 重启，`redo log scan` 跑了 40 分钟——期间业务全黑。回放量 ≈ 当前 LSN − checkpoint LSN，它由刷脏速度决定，而刷脏怕的是集中爆发。所以 InnoDB 用「脏页比率/LSN 差值」双触发渐进刷脏（第 1 篇的 buffer pool LRU midpoint 就是给这个让路的），checkpoint age 上限 `innodb_max_dirty_pages_lsn` 类参数本质是在**限你的 RTO**。
2. **checkpoint 推太快** → 刷脏风暴抢占 IO，写延迟毛刺。这就是「IO 利用率 60% 比 90% 稳」的原因：留给刷脏的余量就是留给恢复时间的余量。

这套「最小最大检查点」的调度思想源自 ARIES（1992 年的论文，至今统治所有主流存储引擎），核心洞察一句话：**恢复时间预算决定刷脏下限，刷脏能力决定检查点推进上限**。做容量规划时把「重启要多久能用」写进 SLA 的团队，国内不超过 5%——而经历过凌晨两点等恢复的团队都会写。

## 五、崩溃恢复：扫描、前滚、回滚

恢复流程是教科书 ARIES 的 InnoDB 实现，源码入口 `recv_recovery_from_checkpoint_finish()`，三段：

- **分析段**：从 checkpoint LSN 顺序扫 redo，对每条记录查页的 `FIL_PAGE_LSN`——页 LSN 比记录 LSN 旧，说明该页是脏的且需要该记录，把页号塞进一张「待修复哈希表」。只扫日志不读数据页，8.0.30 后这段可以并行，且扫描是流式的，恢复时间与 redo 体积线性相关。
- **redo 前滚**：按哈希表把需要的页读进来，重放日志。注意此时 redo 里可能包含**未提交事务**的修改——照放不误。WAL 的哲学是「物理上先重演一切，逻辑上再裁决谁算数」。
- **undo 回滚**：对恢复完成时仍处 ACTIVE 状态的事务（从 undo 段里能重建事务表），用第 3 篇讲过的版本链反向回滚，把未提交修改从页上抹掉。回滚记录本身也写 redo，所以回滚中途再崩溃也能继续——恢复是可重入的，这条性质和第 2 篇里复制的幂等握手一样，是分布式/崩溃语义的底线。

## 六、flush_log_at_trx_commit：三档卖的是 RPO 合同

所有关于 redo 的争论最后都收敛到一个参数。把它讲成「性能选项」是误导，它卖的是**你愿意丢多少数据**：

| 值 | 提交时行为 | 宕机（进程挂） | 主机断电 |
|:---:|:---|:---:|:---:|
| 1 | 写 + fsync | 不丢 | 不丢 |
| 2 | 写到 page cache（OS 已接管） | 不丢 | **丢约 1s** |
| 0 | 每秒由 log_writer 批量写+刷 | **丢约 1s** | 丢约 1s |

架构评审时我的问法从来不是「能不能接受 2 或 0」，而是「**这条链路上有没有第二副本**」。如果下游有 binlog 复制到另一台机器（第 6 篇）、或者业务本身幂等可回放（MQ 驱动的状态机），`2 + 一主一从 + 半同步` 的组合能把断电丢秒级数据变成丢「主从同时秒级丢」的联合概率——这才是谈可靠性的正确姿势。单机 `0` 换三倍 TPS 给订单库，是把自己公司的对账部门送进火坑。

## 七、undo：给回滚和一致性读留的后悔药

redo 管「重做」，undo 管「反悔」：每行修改前的旧值按第 3 篇的版本链挂在 undo 表空间（128 个回滚段，`rseg` 哈希分配）。两个工程事实必须知道：

1. **undo 也写 redo**——回滚本身就是修改，这是「恢复可重入」的根基；
2. **undo 的物理回收由 purge 线程做**（`srv_purge_coordinator`），长事务钉住旧 ReadView → undo 不能清 → `innodb_undo` 暴涨 → 磁盘告警。第 3 篇说的 undo 膨胀事故，回收侧就是这一段。undo 表空间支持 truncate 但需要它真的空了，所以「定时 kill 超过 N 小时的事务」几乎是核心库的标配保险丝。

## 八、架构师视角的几条启示

1. **一切写存储都是 WAL 的变体**。Kafka 的 log 段、RocketMQ 的 commitlog、PG 的 xlog、甚至 Redis 7 的 Multi-Part AOF（第 6 篇提过），骨架都是「顺序日志 + 检查点 + 回放」。源码读过一家，其他家先看格式文档就能上手。
2. **可靠性参数是商务合同不是技术指标**。改 `flush_log_at_trx_commit` 之前，先让业务方在「丢 1 秒数据」的邮件上回复确认——把技术债显式成共识，比事后写故障复盘体面得多。
3. **恢复时间必须演练**。没演练过崩溃恢复的集群，等于没有容灾：crash 一次主库，观察从 checkpoint 追平要多久，这个数字应该出现在你的容量报告里，而不是第一次出现在事故报告里。
4. **环形缓冲是稳定性的分水岭设计**。log_buffer、repl_backlog、Kafka 的 page cache、连接池——凡是「生产者快消费者慢」的地方都有同一个停写/溢出问题，容量公式相通：缓冲 ≥ 峰值速率 × 最慢恢复时长。
5. **两层原子（mtr/事务）的分离**值得抄进自己的系统设计：批量操作里「单条物理改动的原子性」和「一批业务改动的原子性」分给两个机制，中间用日志解耦——很多自研存储把两层混在一起，最后既慢又不安全。

## 九、下一篇

redo 保证了单机 crash-safe，但 DBA 圈的千年战争从来不在单机：**redo 与 binlog 的两阶段提交**——为什么 MySQL 非要有两份日志、`prepare` 卡在中间时主从会怎样、以及「组提交」如何把两 fsync 合成一 fsync。第 5 篇《锁与死锁检测》先暂放，两阶段提交讲完复制与锁会串得更顺——我们把顺序微调为：binlog 与两阶段提交 → 锁与死锁 → 复制。锁的部分会回收第 3 篇「半一致读」留下的所有伏笔。
