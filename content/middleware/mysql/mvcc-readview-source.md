---
aliases: ["/mysql/mvcc-readview-source/"]
weight: 3
title: "MySQL 源码解析（三）：事务与 MVCC——ReadView 判据、版本链，以及快照读为什么不加锁"
date: 2026-12-17 15:58:00
description: "接续第 2 篇 row_search_mvcc 的第 2、3 步：从 trx_t 的懒启动与事务号分配，到 ReadView 四元组（m_ids/min_trx_id/max_trx_id/created_upcr）的可见性判据；拆解 DB_TRX_ID/DB_ROLL_PTR 版本链与 trx_undo_prev_version_build 的前版本构造；讲清 RC 与 RR 在 ReadView 生成时机上的唯一分岔、purge 与长事务的因果账，以及快照读到底在什么情况下才真正加锁。"
categories: [MySQL]
tags: [MySQL, 源码解析, InnoDB, MVCC, ReadView, undo, 事务, RC, RR]
---

## 一、先把上一篇欠下的两行账还掉

第 2 篇拆 `row_search_mvcc()` 的五步主干时，第 2 步「加锁」和第 3 步「可见性」我只各给了一行：

```cpp
if (prebuilt->select_lock_type != LOCK_NONE)
    lock_clust_rec_read_check_and_lock(...);
if (!lock_clust_rec_cons_read_sees(rec, prebuilt->trx->read_view, ...))
    rec = trx_undo_prev_version_build(rec, ...);
```

很多资料把 MVCC 讲成「三个隐藏字段 + 两个版本 + 一个 undo 日志」的背诵条目，这是把结论当成了机制。机制层面的问题是：**一个事务凭什么判断某一条记录的某个版本对自己可见？** 回答不了这个，「RC 和 RR 的区别」就只能是「快照生成时机不同」的车轱辘话。这一篇就把这两行展开——顺带说清楚一件更实用的事：快照读到底在什么情况下会真的加锁。

先给全系列定个锚点：**InnoDB 的并发控制是「一致性读走 MVCC、当前读走锁」的双轨制**。MVCC 不是锁的替代品，是读路径上绕开锁的那条岔路。两条轨在 `row_search_mvcc` 里交汇，这也是为什么第 2 篇说索引、事务、锁在源码里是同一个循环的三个分支。

## 二、trx_t：一个懒启动的对象，和一串只增不减的编号

InnoDB 里的事务对象是 `trx_t`（`include/trx0trx.h`），每个客户端连接闲置时池化一个，开始事务后绑定到会话：

```cpp
/* storage/innobase/include/trx0trx.h —— 简化 */
struct trx_t {
    trx_id_t                    id;        /* 全局单调递增，只在写时分配 */
    read_view_t*              read_view; /* 一致性读的快照，本篇主角 */
    trx_state_t               state;       /* NOT_STARTED / ACTIVE / COMMITTED_IN_MEMORY */
    TrxSysMutex               mutex;
    mysql_mutex_t             trx_mutex;
    list<lock_t>            locks;       /* 第 4 篇展开 */
    trx_rseg_t*               rseg;        /* 回滚段：undo 的归属 */
    /* ... isolation_level / is_read_only / started_by_mysql ... */
};
```

三个在评审慢 SQL 和排查锁问题时真正用得到的细节：

**1. 事务是懒启动的。** `trx_start_if_not_started()` 只在第一次需要资源（读加快照、写分配 undo）时才把状态推到 ACTIVE。`BEGIN` 本身几乎什么都不做——这就是为什么「事务里第一条语句很便宜，但从第一条写语句开始一切都不一样」：写路径要走 `trx_assign_id_for_trx()` 从全局计数器领取 `trx_id`，并绑定回滚段。一个只读事务甚至可以永远没有 `trx_id`（`id == TRX_ID_MAX` 附近的哨兵值），它只需要 ReadView，不需要被别人的 ReadView 看见。

**2. `trx_id` 全局单调递增、永不复用。** 它是 MVCC 判据的全部原料。注意它是**分配顺序**而不是提交顺序——trx 100 可能比 trx 101 晚提交。这个错位正是下面 ReadView 判据里 `m_ids` 存在的原因。

**3. 只读事务走无锁快路径。** `is_read_only` 的事务不进 `mysql_trx_list`，purge 和状态查询都不为它们买单。5.7+ 的 `autocommit=1` 裸 SELECT 能扛住高并发，一部分功劳在这里。

## 三、ReadView：四元组判据，一次 `find_visible` 定生死

ReadView 的本质是一份「我启动快照那一刻，哪些事务还没提交」的名单。8.0 的判据在 `ReadView::changes_visible()`（`include/read0read.h`，`lock0read.cc` 有实现）：

```cpp
/* storage/innobase/read/read0read.cc —— 简化重构 */
bool PrivateReadView::changes_visible(trx_id_t trx_id, const dict_index_t* index) {
    if (trx_id < m_low_limit_id) {              /* 快照生成前就已分配 */
        if (m_ids.empty()) return true;
        /* 二分：在 m_ids 有序数组里找 trx_id */
        auto it = std::lower_bound(m_ids.begin(), m_ids.end(), trx_id);
        return (it == m_ids.end() || *it != trx_id);  /* 不在名单里 = 已提交 = 可见 */
    }
    if (trx_id >= m_upcr_id_limit) return false; /* 快照之后才开始，必然不可见 */
    return false;  /* 保守：边界外一律不可见，走版本链 */
}
```

四个关键字段（对照 5.7 的经典四元组，8.0 的 `PrivateReadView` 做了裁剪但语义等价）：

| 字段 | 含义 | 判据作用 |
|:---|:---|:---|
| `m_create_lsn` / 创建点 | 快照生成的时刻 | 一切判断的基准 |
| `m_ids` | 创建时**活跃（已分配 id 未提交）**的事务 id 有序数组 | 逐条排除：在名单里 → 不可见 |
| `m_low_limit_id`（旧 min_trx_id 语义合并于此） | 创建时下一个将分配的 id | `trx_id < 下界` → 创建前已提交，直接可见 |
| `m_upcr_id_limit`（旧 max_trx_id 语义） | 创建时已分配的最大 id + 1 | `trx_id ≥ 上界` → 创建后才开始，必然不可见 |

对一条记录的 `DB_TRX_ID` 做判定，顺序是：**先比上界（新于快照，不可见）→ 再比下界（早于快照，可见）→ 最后二分查名单**。注意这个判据**不看这条记录改没改完，只看改它的事务提交没提交**——而「提交没提交」是通过「在不在活跃名单里」间接推出的。这就是 `m_ids` 存在的全部理由，也解释了为什么 trx_id 的分配顺序和提交顺序的错位不影响正确性：名单快照拍的是「还没提交」，不是「还没执行完」。

顺带一个 8.0 的改动值得知道：RR 下 ReadView 由 `SharedReadView` 升级为事务私有的 `PrivateReadView`（`sv_pool` 池化管理），因为共享视图要求全局维护、每次提交都要通知所有持有者，在高并发短事务场景下 `trx_sys mutex` 是真实热点。私有化用一点内存换掉了这把全局锁——又一个「边界与代价」的例子。

## 四、版本链与 `trx_undo_prev_version_build`：不可见时去哪找旧值

可见性判定的对象不是「行」，是「行的某个版本」。第 1 篇讲过每行有两个隐藏列：6 字节的 `DB_TRX_ID`（最后修改它的事务）和 7 字节的 `DB_ROLL_PTR`（指向 undo log 里的上一版本）。undo 记录按 `rseg → trx_undo_t → undo page` 组织（`trx0undo.cc`），一个事务的修改串成一条链，而同一行被不同事务先后修改，又把这些链穿成**行级版本链**：

```text
聚簇索引页上的当前版本 (trx_id=103, roll_ptr) ──► undo: (trx_id=101, roll_ptr) ──► undo: (trx_id=97, ...)
```

第 2 篇第 3 步里的 `trx_undo_prev_version_build()`（`row0row.cc`）做的就是沿着 `roll_ptr` 逐版本回溯，每取一个前版本就再跑一遍 `changes_visible()`，直到遇到可见版本或链尽：

```cpp
/* row0row.cc :: row_undo_mod —— 反向重放 undo，简化 */
/* 从当前 rec 取 DB_ROLL_PTR → trx_undo_rec_get() 读出 undo record
   → 按 undo 类型(INSERT/UPDATE/PURPOSE)反向应用字段差量 → 生成前镜像 */
```

两个工程推论直接从这条链上长出来：

- **undo 是版本链的载体，purge 是它的垃圾回收。** 事务提交后 undo 不能立刻删——可能还有 ReadView 引用着链上的旧版本。purge 线程（`srv0purge.cc`）定期清理「对所有存活 ReadView 都不可见」的最老版本。**长事务的真正危害在这里**：一个挂着老 ReadView 的事务会让 purge 停摆，undo 表空间暴涨、版本链变长（每条记录的可见性判定要回溯更多跳），并且连带把 binlog 位点钉死、复制延迟拉大。我们生产上出过一次 undo 表顶到 900G，追根溯源是某报表任务 `BEGIN` 之后忘提交挂了 20 个小时——`information_schema.innodb_trx` 里按 `trx_started` 排序，一分钟定位，这类事故贵在不平时没人看这张表。
- **二级索引的可见性判定是页级剪枝的。** 第 2 篇提到的 `PAGE_MAX_TRX_ID` 在这里闭环：整个页的最大修改事务号 < ReadView 下界，页内所有二级记录直接可见，**不用回表验证**；否则逐条回聚簇索引取 `DB_TRX_ID` 判。RC 下这个剪枝经常失效（页被新事务反复修改），这是「RC 下二级索引查询更容易触发回表」的底层原因之一。

## 五、RC 与 RR：全部差别只在一行「何时重建快照」

把上面机制装配起来，两种隔离级别的源码差异小到令人意外——就在 `row_search_mvcc()` 开头：

```cpp
/* row0sel.cc —— 简化 */
if (prebuilt->trx->isolation_level > TRX_ISO_READ_COMMITTED) {
    /* RR/Serializable：事务里第一个一致性读创建 ReadView，之后复用 */
    if (!prebuilt->trx->has_read_view())
        MVCC::view_open(prebuilt->trx);           /* 只此一次 */
} else {
    /* RC：每条语句都关闭旧视图、开新视图 */
    if (prebuilt->row_read_type == ROW_READ_TRY_SNAPSHOT && !trx->register_view)
        MVCC::view_open(prebuilt->trx);           /* 语句级 */
}
```

- **RR**：ReadView 事务级。同一事务内两次快照读之间，即使别的事务提交了修改，判据用的还是同一份名单——于是「可重复读」，以及幻读的规避（配合第 4 篇的间隙锁补齐范围语义）。
- **RC**：ReadView 语句级。每条语句重新拍快照，所以能看见别的事务刚提交的新版本——「读已提交」。所有行在 RC 下都取**最新版本**（找不到可见版本也不走版本链，直接锁等待），这同时让 undo 保留压力小得多。

面试里「RC 和 RR 的区别」，源码级正确答案就是这一句：**`MVCC::view_open` 的调用位置不同**。至于「RR 靠 MVCC 解决幻读」要打个星号：快照读之间幻读确实看不见，但**当前读**（`SELECT ... FOR UPDATE`）走的是锁路径，防幻读靠间隙锁——这是第 4 篇的主题，两轨制再次出场。

## 六、快照读真的不加锁吗——三个例外

「MVCC 读不加锁」是对的但不完整。`row_search_mvcc` 第 2 步那个 `if` 的完整语义：

```cpp
/* 伪码汇总：何时一致性读也要加锁 */
1. SELECT ... FOR UPDATE          → select_lock_type = LOCK_X，当前读
2. SELECT ... LOCK IN SHARE MODE  → LOCK_S，当前读
3. UPDATE/DELETE 的扫描路径        → 内部就是当前读，逐行加锁
4. RC 下的 UPDATE 半一致读          → try_semi_consistent_read()：
   记录被他人锁住时，不加锁等待，先读最新版本做 WHERE 判定，
   不匹配就跳过——把「锁等待」换成「无谓匹配」，大幅减少 UPDATE 的排队
```

第 4 条是 RC 的隐藏福利，也是「同一句 UPDATE，RC 比 RR 锁冲突少很多」的真正机制之一：`lock_clust_rec_read_check_and_lock()` 之前先走 `row_try_semi_consistent_read()`，不满足条件的行**连锁都不摸**。RR 没这个待遇，因为间隙锁语义要求它把扫描范围整体罩住。

## 七、架构师视角

1. **把 MVCC 理解成「用版本号做的读优化」，而不是「无锁并发」的玄学。** 它的账单很清楚：每行 13 字节隐藏列、undo 空间、版本链回溯的 CPU、purge 线程的后台 I/O。写多读少且读要新鲜值时，MVCC 只是把成本挪了个地方。
2. **长事务治理是容量问题不是态度问题。** undo 膨胀、purge 滞后、复制延迟、私有 ReadView 占内存——这些都能从 `innodb_trx` 的 `trx_started` 和 `information_schema.innodb_metrics` 的 purge 水位里量出来。上线前给所有带 `BEGIN` 的服务加事务超时和只读兜底，是我现在做代码门禁的硬项。
3. **选 RC 还是 RR，本质是选「快照粒度」和「锁语义」的组合包。** 想要半一致读、更少的间隙锁冲突、可接受的语句间不一致（多数互联网业务用 binlog ROW 格式后 RR 的唯一优势也没了），RC 是工程上的多数派；想要事务内分析视图稳定，RR。这个决策要写进 ADR，因为它同时约束 SQL 行为、锁竞争模型和主从一致性前提——不是 DBA 心情问题。
4. **可观测性要下沉到版本链。** `EXPLAIN` 看不出你在回溯 undo。定位「走了索引但就是慢」时，`SHOW ENGINE INNODB STATUS` 里的 history list length（未 purge 版本积压）和 `innodb_purge_*` 线程状态，是比执行计划更早该看的镜子。

## 八、下一篇预告

可见性解决「读哪个版本」，但这一篇里被改过的页只在内存里——buffer pool 里的脏页如果此刻宕机，已提交的事务怎么办？下一篇进入 **redo/undo 与崩溃恢复**：WAL 的 `log_writer → log_flusher → log_writer_notifier` 三线程流水线、`log_buffer` 与 `fsync` 的组批（group commit）、`checkpoint` 水位怎么决定崩溃恢复要回放多少 redo、mtr（mini-transaction）如何保证「改一个 B+ 树的两个页」这种操作的原子性，以及 `innodb_flush_log_at_trx_commit` 三个值各自的 RPO 合同。读完它，第 1 篇结尾那条「提交 = redo 落盘 + binlog 落盘」的预告就只差两阶段提交最后一块了。
