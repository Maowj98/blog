---
aliases: ["/mysql/locks-deadlock-source/"]
weight: 6
title: "MySQL 源码解析（六）：锁与死锁检测——gap lock 撑起的世界与 O(n) 风暴"
date: 2026-12-20 21:55:00
description: "InnoDB 行锁的真实形态：lock0lock.cc 里的锁模式与兼容性矩阵、记录锁/间隙锁/临键锁三层结构如何撑起 RR 的幻读防线、插入意向锁与 gap 的冲突矩阵为什么让并发插入变成排队、死锁检测的等待图算法在热点行上如何退化为 O(n) 风暴、innodb_deadlock_detect=OFF + 低超时的适用场景、show engine innodb status 死锁日志的逐段解读，以及第 3 篇半一致读伏笔的最终回收。"
categories: [MySQL]
tags: [MySQL, 源码解析, InnoDB, 行锁, gap lock, next-key lock, 死锁检测, lock0lock]
---

## 一、锁是并发控制的全部账单

前面五篇把单条写路径讲完了：索引定位、MVCC 读、redo 落盘、binlog 承诺。但真实系统里事务是**并发**的，第 5 篇结尾埋的那句话——「锁在 commit_stage 才释放」——意味着每一个提交都在给别人制造等待。这一篇把 InnoDB 的锁子系统（`storage/innobase/lock/lock0lock.cc`，加上 8.0 拆出的 `lock0table.cc` 等）摊开：**锁不是功能，是账单**。你为可串行化买的每一分隔离级别，都会以等待、超时或死锁回滚的形式寄回来。

先纠正一个流传极广的简化说法：「InnoDB 只有行锁」。源码里 InnoDB 的锁按粒度确实只锁到行，但**行的形态有三种**——记录（record）、间隙（gap）、临键（next-key），再加上意向锁和插入意向锁，组合出一个很多人只见过事故、没见过全貌的矩阵。

## 二、锁模式与兼容性：源码里的第一张表

`lock_sys->mutex`（8.0.18 后按分片拆成多把 `lock_hash_latch`）保护的全局锁表里，每个锁对象核心是模式字段的位组合（`lock_t::mode`）：

```
LOCK_S / LOCK_X                    共享 / 独占
LOCK_REC_NOT_GAP                   仅锁记录本身
LOCK_GAP                           仅锁间隙（不含记录）
LOCK_ORDINARY                      = next-key，间隙+记录
LOCK_INSERT_INTENTION              插入意向（本质是 gap 上的 S 型占位）
LOCK_TABLE → LOCK_IX 等            表级意向锁，只做层级声明
```

意向锁（IS/IX）常被面试答案带过，但在源码里它是**必要的一致性协议**：`LOCK TABLE ... LOCK IN WRITE MODE` 或 DDL 要加表级 X 时，逐行扫描锁表成本不可接受；IX 让表级请求只需检查表上有没有互斥的 IS/X 意向（`lock_table_has()`），O(1) 完成冲突判定。这是典型的「用冗余状态换查询复杂度」——和第 3 篇 `PAGE_MAX_TRX_ID` 页级剪枝同一个思路。

判定入口是 `lock_has_to_wait()`：先查模式兼容矩阵（S 与 S 兼容、X 与一切冲突），再查「等待者是否已在对方队列前面」防饿死。矩阵本身没什么玄机，**玄机全在 gap**：两个事务可以同时持有同间隙的 gap lock（gap 之间彼此兼容），却都插不进去——因为 LOCK_INSERT_INTENTION 与任何 gap 冲突。

## 三、RR 的幻读防线：next-key locking 的几何学

UPDATE/DELETE 走 `lock_sec_rec_read_check_and_lock()` / `lock_clust_rec_read_check_and_lock()`，在 RR 下对**扫描命中的记录**加 next-key lock（`LOCK_ORDINARY`）= 记录锁 + 它前面那个间隙的 gap 锁；对**最左匹配但未命中的边界**，只留 gap 锁挡住新记录。这就是 InnoDB 对「可重复读消除幻读」的实现方式：**不是快照魔法，是间隙上的围栏**。

几个必须用实验记住的推论：

- **唯一索引等值查询命中记录 → 退化为记录锁**（`lock_rec_convert_next_key_lock_index_equal_search` 路径），间隙放开。这是「等值走唯一索引不幻读也不挡插入」的源码依据，也是第 2 篇「索引设计决定锁粒度」的最终兑现——**索引不只是查询路径，还是锁的边界**。
- **非唯一索引等值 → next-key + 下一个间隙**，扫过的每条记录都带围栏，所以一个低选择率 UPDATE 能把半个索引段锁住。
- **无索引的 UPDATE → 全表 next-key**，等价于事实上的表锁。线上「一条没走索引的 UPDATE 卡住所有插入」的事故，源码里就是这条路径。

RC 下 `lock_gap_check` 直接跳过 gap（`innodb_locks_unsafe_for_binlog` 时代后由隔离级别控制），只保留记录锁——幻读放行，并发度换回来。所以「把核心库降到 RC」不是一个参数开关，是**把幻读责任从数据库转移给应用**（业务要么接受重复行，要么自己用唯一约束/去重兜底）。我在技术管理岗位上推动 RC 的场合，从不允许不同时收走 `SELECT ... FOR UPDATE` 当围栏用法的需求单——那是两笔相反的账。

## 四、插入意向锁：并发插入为什么排队

INSERT 走 `lock_insert()`：不加 gap，加 LOCK_INSERT_INTENTION（表示「我要往这个间隙里插」，与其他插入互不冲突），然后进唯一性检查 `lock_check_dup()`。冲突只有一种：**间隙上已有别人的 gap/next-key 锁**。于是经典死锁模板出现了：

```
T1: UPDATE t SET n=1 WHERE id=5 FOR UPDATE;  /* id=5 不存在，RR 下锁住 (4,7) 间隙 */
T2: INSERT INTO t VALUES (6,...);            /* 插入意向，等 T1 */
T3: INSERT INTO t VALUES (6,...);            /* 也等 T1 */
T1 回滚或提交 → T2、T3 同时被唤醒 → 唯一键冲突，后到者拿 S 锁等待前者回滚
```

最后一步 T3 对 T2 的「重复键检查共享锁」是 `lock_check_dup()` 里最阴的一笔，也是线上「插入莫名死锁」第一大来源。解法不在数据库：**把冲突消灭在应用层**（先查后插 + 唯一键 + 捕获 1062 幂等重试），或降 RC 去掉间隙围栏。

## 五、死锁检测：wait_depth、O(n) 风暴与关闭它的人

InnoDB 默认不做超时排队检测死锁，而是**每次加锁入队时主动检测**：`DeadlockDetector::run()` 从当前等待者出发沿「我在等谁」做 DFS，起点线程编号最大者优先（`wait_lock` 的 `wait_started` 次序），找到环即判定死锁，挑代价最小的事务回滚（`trx_undo_no` 少、持锁少者，`死锁日志里的 WAITING/ROLLING BACK` 就是裁决结果）。

单环检测很便宜，贵的是**等待链长度**。热点行（秒杀扣库存、账户余额单行）上成百上千事务排队，每来一个新等待者都要沿链做一次 DFS，最坏 O(n)；n 个并发同时入队就是 **O(n²) 风暴**——CPU 全部烧在 `DeadlockDetector` 的栈上，TPS 反而崩了。这就是 5.7 之前 wait_depth 参数（只检测链上前 N 层，超出跳过）的来历，8.0 把它固化为 `deadlock_detect` 线程池化 + 从等待者反向遍历的近似 O(n) 算法。即便如此，热点行 + 高并发下死锁检测仍是可测量的 CPU 大头。

所以出现了一个反直觉的生产配置：**热点行场景 `innodb_deadlock_detect=OFF` + `innodb_lock_wait_timeout=1`**（Percona 在秒杀场景验证过）。逻辑：关闭主动检测，等待者靠超时退出，每次超时代价 O(1) 且固定；死锁变少但真死锁要等 1 秒才暴露。这是典型的**用延迟换 CPU 上限**——我评审这种配置只问一句：你的业务能接受 P99 里出现整齐的 1 秒吗？能，就关；不能，就回去优化热点行本身（合并更新、分片扣减、Redis 预扣）。永远不要让参数替你回答业务问题。

## 六、半一致读伏笔回收 + 死锁日志解读

第 3 篇埋的 `try_semi_consistent_read()`：UPDATE 扫描时若行上有 X 锁，RC + `innodb_rollback_on_timeout=OFF` 下**不等待**，直接读该行的最近已提交版本继续扫，扫完再回来对命中行加锁重读——把「边扫边锁」改成「先读后锁」，缩短持锁窗口。RR 下不可用（快照与当前行不一致会破坏可重复读承诺）。伏笔回收：**gap 围栏挡住的是插入，半一致读绕开的是等待**，一个管几何，一个管时序，共同决定 UPDATE 的并发表现。

`SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK` 段是排障唯一现场（默认只留最近一次，`innodb_print_all_deadlocks=ON` 才会全进 error log，生产必开）。读的顺序：先看两个事务各自的 `QUERY` 和 `TABLE ... INDEX ... `（哪个索引上的锁——第 2 篇说过，**锁挂在索引上而不是表上**），再看 `X-lock ... insert intention waiting for lock` 的类型组合，最后看 `WE ROLL BACK TRANSACTION (n)` 的裁决。九成死锁的根因是两条：更新顺序不一致（业务层全局排序后按序更新即可根治）、`lock_check_dup` 重复键。

## 七、架构师视角的几条启示

1. **锁冲突是索引设计的函数**。同一句 SQL，索引不同锁范围差一个数量级。Code review 里 UPDATE/DELETE 必须显式回答「走哪个索引、锁哪些行、挡哪些间隙」——答不出就不许上线。
2. **隔离级别是产品决策，不是 DBA 默认值**。RR 的间隙锁是给「不读不写的第三方」准备的防线，多数互联网场景宁可降 RC + 唯一约束 + 幂等，把复杂度收进应用。定这个参数的人必须同时定下补偿设计。
3. **死锁检测的开销与持锁事务数平方相关**。任何「单行高频更新」需求（计数器、余额）出现时，第一反应不是调 `innodb_deadlock_detect`，而是问「这行该不该存在」——分片、合并、预扣，让热点从物理上消失。
4. **超时和检测是一对替代方案，不是一个开关**。`lock_wait_timeout`（元数据锁）、`innodb_lock_wait_timeout`（行锁）、检测线程池——它们共同构成等待治理的三个阀门，压测时要分别标定，缺一都会在大促当晚给你惊喜。
5. **可观测性必须留现场**。`innodb_print_all_deadlocks=ON`、周期性抓 `performance_schema.data_locks`/`data_lock_waits`（8.0 替代废弃的 `information_schema.INNODB_LOCKS`）落库，比事后在 error log 里找「最近一次」靠谱得多。锁问题永远是证据游戏。

## 八、下一篇

至此 InnoDB 的单机世界闭环：读（MVCC）、写（redo）、承诺（binlog）、并发（锁）。最后一篇《复制与高可用》收官——主从之间传的到底是什么（binlog 三种发送格式与 `mysqlbinlog` 的对照）、`Rpl_semi_sync_*` 的 BEFORE_SYNC 与 AFTER_SYNC 丢数据差异如何衔接第 5 篇九宫格、LOGICAL_CLOCK 并行回放怎么利用第 6 篇的「锁关系决定依赖」、以及主库断电那一秒从库该不该自动升主（自动 failover 的脑裂代价与仲裁设计）。收官之后，本知识库按序开 RocketMQ 源码新系列。
