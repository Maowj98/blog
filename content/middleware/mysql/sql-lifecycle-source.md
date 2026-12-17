---
aliases: ["/mysql/sql-lifecycle-source/"]
weight: 1
title: "MySQL 源码解析（一）：一条 SQL 的完整调用链，与 InnoDB 的页/表空间世界观"
date: 2026-12-14 09:00:00
description: "MySQL 源码系列开篇总纲：从 do_command/dispatch_command、mysql_parse 与 JOIN::optimize，到 handler 抽象边界与 row_search_mvcc，走完一条 SQL 的调用链；再建立 InnoDB 表空间→段→区→页→行、页内槽目录与缓冲池 LRU midpoint 的世界观，把后续索引、事务、redo/undo、锁的坐标系先立起来。"
categories: [MySQL]
tags: [MySQL, 源码解析, InnoDB, 表空间, 缓冲池, handler, 调用链]
---

## 一、开篇先立坐标系：为什么第一篇必须是总纲

Redis 源码连载走完七篇，我用的顺序是「依赖展开方向」：先字节结构，再容器、对象、调度、落盘、多机。MySQL 比 Redis 大一个数量级（8.0 源码百万行级），如果一上来钻 `lock0lock.cc` 或 `trx0trx.cc`，看三行就会被上下文淹没。

带团队做技术攻坚时我立过一条规矩：**进源码之前，先把调用链和内存/磁盘的最小单位画在白板上**。因为后面所有争论——索引为什么回表、MVCC 读为什么不加锁、redo 为什么先写、两阶段提交为什么不能省——本质上都是这两张图的推论。这一篇不深挖任何一个模块，只做两件事：把一条 SQL 从网卡走到磁盘的路径打通，把 InnoDB 的页/表空间世界观立起来。后续每一篇都是在这条链上截取一段放大。

## 二、连接与分派：一个连接一个 THD

服务端入口在 `sql/mysqld.cc` 的 `mysqld_main()`，连接由 `Connection_handler_manager` 接进，每个连接分配一个 `THD`（`sql/sql_class.h`）——这是贯穿全链路的「会话上下文」：事务、锁、临时表、用户变量、当前库、警告，全挂在它身上。

```cpp
/* sql/sql_parse.cc :: do_command() —— 简化 */
bool do_command(THD *thd) {
    /* 从 net buffer 读一个命令包，命令码在首字节 */
    rc = thd->get_protocol()->get_command(&com_data, &command);
    /* ... */
    return dispatch_command(thd, &com_data, command);
}

/* sql/sql_parse.cc :: dispatch_command() —— 简化 */
switch (command) {
case COM_QUERY:
    mysql_parse(thd, &parser_state);   /* 绝大多数 SQL 走这里 */
    break;
case COM_STMT_PREPARE:  /* ... 预处理语句 */
case COM_PING:          /* ... */
}
```

一个设计判断值得先点出来：**THD 是线程级、而非语句级**。连接复用（线程池/长连接）时，上一语句留下的锁、临时表、事务状态会污染下一语句——生产上 `SET autocommit=0` 后忘记提交、连接池把带事务的连接借给别的请求，根因都在这里。抽象泄漏不发生在代码里，而发生在使用方式上。

## 三、解析、重写与优化：EXPLAIN 看的是这一层的产物

```cpp
/* sql/sql_parse.cc :: mysql_parse() —— 简化 */
void mysql_parse(THD *thd, Parser_state *parser_state) {
    /* bison 生成的 sql_yacc.yy：词法+语法 → Parse_tree_root */
    if (parse_sql(thd, parser_state, nullptr) == 0) {
        /* 上下文解析：库表/列/函数绑定，生成 Query_block 与 Item 树 */
        mysql_execute_command(thd, true);
    }
}
```

`LEX` 与 `Query_block` 是「语义化的 SQL」：`Item` 树描述表达式，`TABLE_LIST` 描述表与连接，`Query_block` 描述一个查询块。之后 `mysql_execute_command()` 按 `sql_command` 分派（`SQLCOM_SELECT` / `SQLCOM_UPDATE` / …），SELECT 进入 `Sql_cmd_select::execute()` → `Query_expression::execute()` → `JOIN::optimize()`：

```cpp
/* sql/sql_optimizer.cc :: JOIN::optimize() —— 简化 */
/* 1) 条件化简/等价变换：恒真恒假、常量折叠、分区裁剪、子查询改写 */
/* 2) 访问路径选择：range / ref / eq_ref / ALL，按代价模型估算 */
Optimize_table_order(thd, this, ...).choose_table_order();
/* 3) 生成 QEP_tab 执行计划（EXPLAIN 输出即它的可读化） */
```

我评审慢 SQL 时反复强调：**EXPLAIN 是优化器的「决策结果」，不是执行器的「运行事实」**。优化器基于统计信息（`innodb_table_stats` / `index_stats`，采样页数由 `innodb_stats_persistent_sample_pages` 决定）估算行数，统计信息过期、直方图缺失、数据倾斜，都会让它选错连接顺序。所以「EXPLAIN 走了索引但还是慢」不算玄学，是代价模型的输入失真。这一层后面会单独开一篇。

## 四、handler：MySQL 最值钱的一条架构边界

优化器产出计划后，执行器不直接碰数据文件，而是调 `handler` 虚函数表：

```cpp
/* sql/handler.h —— 存储引擎插件接口（节选） */
class handler {
public:
    virtual int index_read(uchar *buf, const uchar *key, uint key_len,
                           enum ha_rkey_function find_flag) = 0;
    virtual int index_next(uchar *buf) = 0;
    virtual int rnd_init(bool scan) = 0;
    virtual int rnd_next(uchar *buf) = 0;
    virtual int write_row(uchar *buf) = 0;
    virtual int update_row(const uchar *old, uchar *new_data) = 0;
    virtual int delete_row(const uchar *buf) = 0;
    /* ... start_stmt / external_lock / ha_prepare_low ... */
};
```

`handlerton` 注册引擎能力（是否支持事务、XA、行锁），`ha_innobase` 实现这些虚函数。Server 层（解析、优化、binlog、权限、复制）与引擎层（B+树、事务、锁、缓冲池）由此解耦——MyISAM、InnoDB、RocksDB 能共存于同一个 mysqld，靠的就是这几十个虚函数，二十多年没大改。

**代价要一起说**：跨层的优化天然滞后。索引条件下推（ICP）、MRR、条件下推到引擎，都是后来一个一个补的「在边界上开洞」；而像「让优化器感知缓冲池里哪些页是热的」这类跨层协同，至今做不干净。任何稳定接口都在拿「层间信息隐藏」换「层间联合优化」，这是 MySQL 架构最典型的一笔 trade-off。

InnoDB 侧对应的入口是 `ha_innobase::index_read()` → `row_search_mvcc()`（`storage/innobase/row/row0sel.cc`）。这条函数后面会反复出现：它同时承担定位、MVCC 可见性判断、加锁、回表、ICP 过滤。记住这个坐标：**SQL 的世界在这里结束，页与事务的世界从这里开始**。

## 五、InnoDB 世界观：表空间 → 段 → 区 → 页 → 行

先把单位钉死，否则「页分裂」「写放大」「聚簇」全是空话：

| 层级 | 大小 / 组成 | 作用 |
|:---|:---|:---|
| 表空间 `.ibd` | 若干区 | 每表独立（`innodb_file_per_table`，8.0 默认） |
| 段 segment | 由 inode 管理 | 索引分叶子段/非叶子段，各管各的空间 |
| 区 extent | 1MB = 64 页 | 连续页，保证 B+树叶子节点的顺序 I/O |
| 页 page | 默认 16KB | **I/O、缓冲、加锁、恢复的最小单位** |
| 行 record | 变长 | 按主键顺序串成页内单向链表 |

页头里这几项是理解全部后续内容的钥匙：

```cpp
/* storage/innobase/include/fil0fil.h / page0page.h —— 简化 */
#define FIL_PAGE_DATA      38      /* FIL_HEADER：checksum/页号/上一页/下一页/LSN/type */
#define PAGE_HEADER        36      /* 从这里起 56 字节：槽数、堆顶、记录数、空闲链、目录 */
#define FIL_PAGE_PREV      26      /* 页间双向链表：同层叶子页顺序扫描靠它 */
#define FIL_PAGE_NEXT      34
#define PAGE_N_DIR_SLOTS   0       /* PAGE_DIRECTORY 槽数 */
#define PAGE_HEAP_TOP      2
#define PAGE_N_HEAP        4
#define PAGE_FREE          6       /* 已删记录组成的垃圾链，可复用 */
#define PAGE_DIRECTION     /* 上次插入方向，用于顺序插入优化 */
```

页内布局：`FIL_HEADER(38B)` + `PAGE_HEADER(56B)` + 两条伪记录 `infimum` / `supremum` + 用户记录（堆向上长）+ 空闲空间 + `PAGE_DIRECTORY`（槽，向下长）+ `FIL_TRAILER(8B)`。槽目录是**稀疏索引**：每 4~8 条记录记一个槽，页内查找先对槽二分、再在槽内顺着 `next_record` 做最多几次步进——用「少量空间 + 局部线性扫描」换掉页内维护一棵有序树的成本。

记录头里的 `next_record` 是 2 字节相对偏移，指向下一条记录「记录头与数据之间」的位置；配合变长字段长度列表（逆序存放）与 NULL 位图，形成按主键有序的**页内单向链表**。索引页之间再靠 `FIL_PAGE_PREV/NEXT` 串成双向链表。于是全表扫描 = 从最左叶子页起，页内走链表、页尾走双向链；范围查询 = B+树定位 + 顺序链表推进——**B+树负责「找起点」，链表负责「跑得快」**。

还有一条必须刻进脑子：**聚簇索引的叶子页就是数据本身**。「索引即数据，数据即索引」不是口号，它决定了主键选择是物理设计决策：主键过长会撑大每一棵二级索引的叶子（二级索引叶子存的是主键值），随机主键（UUID）会让插入不断命中随机页、触发页分裂与空间碎片。我见过把 UUID 改成自增/雪花 ID 后，同样机型写入吞吐涨 3 倍的案例，根因全在页这一层。

## 六、缓冲池：磁盘不是主存，只是持久化副本

所有页读写都过 `buf_pool_t`：

```cpp
/* storage/innobase/buf/buf0buf.cc :: buf_page_get_gen() —— 简化 */
/* 1) page_hash 按 (space_id, page_no) 查，命中则 pin 并返回帧指针 */
/* 2) 未命中：buf_LRU_get_free_block() 找一个可替换页 */
/* 3) buf_read_page() 发起异步 I/O，读进帧后挂入 LRU */
```

LRU 不是朴素链表，而是 **midpoint insertion**：新页插在 young/old 分界处（默认 `innodb_old_blocks_pct=37`），只有在 old 区存活超过 `innodb_old_blocks_time`（默认 1000ms）才被再次访问时晋升 young。这是典型的「按访问模式设计淘汰策略」——一次全表扫描会把几百个页短时间摸一遍，若直接进 young 头部，热数据就被冲走了。读 Redis 第四篇那个 24bit 近似 LRU 采样、第六篇的 fsync 三档策略时，可以看到同一种判断：**不追求理论最优，只保证真实负载下不崩**。

从这一篇的视角俯瞰，一次 `UPDATE` 的真实闭环是：`buf_page_get_gen` 拿到页 → `mtr_t`（mini-transaction）包住页修改 → 写 redo（`log_buffer` + LSN）、写 undo（旧版本入 undo 页）→ server 层写 binlog → `ha_prepare_low` 与 `tc_log` 做两阶段提交 → 后台 `page_cleaner` 刷脏页。**WAL 的本质是「先把修改记成顺序日志，把随机页刷盘从关键路径上摘掉」**——和 Redis 的 AOF、Kafka 的顺序写日志是同一套工程直觉，只是 InnoDB 多了一层「崩溃恢复时把日志重放到页上」的复杂性。这几步后面逐篇拆。

## 七、架构师视角

1. **分层要落在稳定的窄接口上，而不是堆抽象层。** `handler` 几十个虚函数撑起可插拔引擎 20 年，代价是跨层优化只能逐个「开洞」。评审自研框架时，先看接口有多少个方法、多少年没变，比看类图有用。
2. **先确定系统的最小单位，再谈性能。** InnoDB 的最小单位是 16KB 页：I/O、缓冲、锁、恢复、CRC 全部围绕它。主键设计、页分裂、写放大、缓冲池命中率，都是这个决定的下游推论。
3. **缓冲层是真正的「主存」，持久化层只是副本。** 于是所有一致性问题都变成「内存态与日志态如何对齐」——redo/undo/2PC 不是三个孤立机制，是同一个问题的三个面。
4. **淘汰策略要为访问模式留后手。** LRU midpoint 用一个时间窗区分「扫描」与「真热点」，代价是多一个参数。凡是无法用公式描述的运维期望，最后都会变成事故复盘里的「没想到」。
5. **可观测性必须卡在边界上。** `EXPLAIN`（优化器/执行器边界）、`handler%` 状态量（server/引擎边界）、`SHOW ENGINE INNODB STATUS`（引擎内部）——三个边界各放一面镜子，出事才能分层定位，而不是全库一起抓瞎。

## 八、系列顺序与下一篇预告

本系列仍按依赖展开方向编号跟读：调用链与页世界观（本篇）→ B+树索引与 `row_search_mvcc` → 事务与 MVCC 可见性 → redo/undo 与崩溃恢复 → 锁与死锁检测 → binlog 与两阶段提交 → 复制与 InnoDB/Redo 的呼应。

**第二篇讲索引**：以 `row_search_mvcc()` 与 `page_cur_search_with_match()` 为主线，拆 B+树定位、聚簇索引与二级索引的回表代价、ICP 如何把过滤下推到 `handler` 边界、以及覆盖索引为什么能省掉整段页查找。坐标系已经立好，下一篇就沿着 `index_read` 往下钻。
