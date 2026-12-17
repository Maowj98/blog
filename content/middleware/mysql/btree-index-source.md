---
aliases: ["/mysql/btree-index-source/"]
weight: 2
title: "MySQL 源码解析（二）：B+树索引、row_search_mvcc 与回表的真实代价"
date: 2026-12-14 21:20:00
description: "沿着第 1 篇留下的 handler 边界往下钻：以 btr_cur_search_to_nth_level、page_cur_search_with_match 与 row_search_mvcc 为主线，拆解 B+树定位、聚簇索引与二级索引的物理差异、回表为何把顺序 I/O 变成随机 I/O、ICP 如何在回表前把条件下推到引擎、MRR 与覆盖索引各自的支出项，以及索引设计背后的写放大与缓冲池争用。"
categories: [MySQL]
tags: [MySQL, 源码解析, InnoDB, B+树, 回表, ICP, MRR, 覆盖索引]
---

## 一、从上一篇的那条边界继续往下

第一篇收在 `ha_innobase::index_read()` → `row_search_mvcc()`：SQL 的世界在这里结束，页与事务的世界从这里开始。这一篇就沿着这个入口往下钻一层，回答一个我面试架构岗时必问的问题：

> 一条 `WHERE age > 20 AND city = '杭州'` 走二级索引的查询，代价到底花在哪？

多数人能答到「先查二级索引再回表」，但答不出「回表为什么贵」和「ICP 为什么能救」。因为这两件事都不在 SQL 层面，而在 `row0sel.cc` 和 `btr0cur.cc` 里。先立一个判断：**索引不是"加速器"，是第二份按不同顺序排好的数据**。每建一个索引，就是承诺维护一棵新的 B+树，写放大、空间、缓冲池争用三笔账同时挂上去。这个认知比记任何索引口诀都重要。

## 二、索引对象：聚簇与二级的物理差异

InnoDB 的索引对象是 `dict_index_t`，聚簇与否就是一个标志位：

```cpp
/* storage/innobase/include/dict0mem.h —— 简化 */
struct dict_index_t {
    id_t      id;
    id_t      table_id;
    ulint     n_fields;          /* 用户定义列数 */
    ulint     n_uniq;            /* 唯一性判定的列数 */
    unsigned  type : 4;          /* DICT_CLUSTERED / DICT_UNIQUE / DICT_IBUF ... */
    dict_field_t *fields;        /* 后面还挂着 PK 列（二级索引） */
    /* ... btr_root / page_no / stat_n_leaf_pages ... */
};

/* 未显式定义主键时：取第一个 NOT NULL UNIQUE，否则造 6 字节 DB_ROW_ID */
if (index->type & DICT_CLUSTERED) { /* 叶子页里就是完整行 */ }
```

差异是物理的，不是逻辑的：

| | 聚簇索引叶子 | 二级索引叶子 |
|:---|:---|:---|
| 内容 | 完整行（含 `DB_TRX_ID`、`DB_ROLL_PTR`） | `(索引列…, 主键列)` |
| 顺序 | 主键顺序 | 索引列顺序，同值时按主键排 |
| 数量 | 每表一棵 | 每建一个索引多一棵 |
| 页上附加 | 记录头带事务/回滚指针 | `PAGE_MAX_TRX_ID`（页级最大事务号） |

于是两个结论自然浮出来：**主键越宽，所有二级索引越胖**（叶子要存主键值）；**二级索引天然不保证唯一**，`n_uniq` 会补上主键列来做唯一判定。第一篇讲「UUID 做主键会撑大二级索引」，根因就在这一行 `fields` 里。

`PAGE_MAX_TRX_ID` 后面还会用到：它让 InnoDB 在二级索引页上就能判断「这一页所有记录的修改对当前 ReadView 是否都可见」，可见则**无需回表**去取聚簇记录做可见性判断——一个很省的页级剪枝。

## 三、定位：从根页到叶子，两次「二分 + 局部线性」

`row_search_mvcc()` 的第一步是打开持久游标，最终落到 `btr_cur_search_to_nth_level()`：

```cpp
/* storage/innobase/btr/btr0cur.cc —— 简化 */
void btr_cur_search_to_nth_level(dict_index_t *index, ulint level,
                                 const dtuple_t *tuple, btr_cur_t *cursor) {
    page_no = index->page;                 /* 从 root 页开始 */
    for (;;) {
        buf_page_get_gen(space, page_no, ...);   /* 第 1 篇：过缓冲池 */
        if (page_get_level(block->frame) == level) break;   /* 到目标层 */
        /* 在非叶子页找子页指针 */
        page_cur_search_with_match(block, index, tuple, &up_match, &low_match,
                                   &cursor->page_cur);
        page_no = btr_node_ptr_get_child_page_no(rec, offsets);
    }
    /* 叶子页内定位，记录匹配度供唯一性/范围判断 */
    page_cur_search_with_match(block, index, tuple, &up_match, ...);
}
```

页内查找 `page_cur_search_with_match()`（`page0cur.cc`）正是第一篇那张页结构的兑现：先对 `PAGE_DIRECTORY` 槽做二分，再在槽范围内沿 `next_record` 单链表逐条 `cmp_rec_rec_with_match()`。槽是每 4~8 条一个，所以「二分到粗位置 + 少量线性步进」，而不是页内再维护一棵有序树。

架构上值得停一下：这里没有递归、没有复杂迭代器，就是**一层一层地「读页 → 页内二分 → 拿子页号」**，配合 `btr_pcur_t` 把游标位置缓存下来，供 `index_next` 顺序推进时用。B+树高度通常 3~4 层，意味着一次定位 3~4 次页访问，且非叶子页几乎常驻缓冲池——这就是「千万行表点查仍然是毫秒级」的全部秘密，也是为什么**页大小与扇出（fanout）是比算法复杂度更实际的性能参数**。

## 四、row_search_mvcc：一个函数承担五件事

`row_search_mvcc()`（`storage/innobase/row/row0sel.cc`，两千行量级）是 InnoDB 读取的总闸门，把主干抽出来是这样一个循环：

```cpp
/* row0sel.cc :: row_search_mvcc() —— 主干大幅简化 */
while (...) {
    /* 1) 定位/推进游标（复用上节 btr_pcur） */
    if (!moved) btr_pcur_open_with_no_init(...); else btr_pcur_move_to_next(...);
    rec = btr_pcur_get_rec(pcur);

    /* 2) 加锁：一致性读不加锁；当前读/加锁读在此检查 */
    if (prebuilt->select_lock_type != LOCK_NONE)
        lock_clust_rec_read_check_and_lock(...);   /* 或 lock_sec_rec_... */

    /* 3) MVCC 可见性：不可见则沿 DB_ROLL_PTR 走 undo 链构造前版本 */
    if (!lock_clust_rec_cons_read_sees(rec, prebuilt->trx->read_view, ...))
        rec = trx_undo_prev_version_build(rec, ...);   /* 第 3 篇展开 */

    /* 4) ICP：回表之前，先用 server 下推的条件过滤一次 */
    if (prebuilt->idx_cond)
        if (row_search_idx_cond_check(mysql_rec, prebuilt, rec, offsets) != ICP_MATCH)
            goto next_rec;                    /* 不匹配：省掉整次回表 */

    /* 5) 二级索引 → 回表取聚簇记录；聚簇/覆盖索引则直接组装行 */
    if (prebuilt->need_to_access_clustered)
        row_sel_get_clust_rec_for_mysql(...);   /* 用 PK 再走一次 B+树定位 */
    row_sel_store_mysql_rec(...);               /* 写回 handler 的 mysql_rec 缓冲 */
}
```

第 1 篇说「这条函数后面会反复出现」，原因就在这五步：定位、加锁、可见性、条件下推、回表，全都挤在同一条路径上。也正因如此，**索引、事务、锁这三块源码在 InnoDB 里根本不是三个模块，而是同一个循环里的三个分支**——这决定了后续几篇的阅读顺序不能随意调换。

## 五、回表：顺序 I/O 在这里被「随机化」

第 5 步 `row_sel_get_clust_rec_for_mysql()` 是代价的转折点。二级索引扫描是**顺着叶子页双向链表顺序走**的（第一篇的 `FIL_PAGE_NEXT`），但每拿到一个 `(age, city, PK)`，就要用 PK 去聚簇索引重新定位一次：

```cpp
/* row0sel.cc :: row_sel_get_clust_rec_for_mysql() —— 简化 */
dtuple_set_fields(clust_search_tuple, clust_index, rec_get_... /* 从二级记录取 PK */);
btr_pcur_open_with_no_init(clust_index, clust_search_tuple, PAGE_CUR_LE, ...);
/* 一次完整的 B+树定位，页数虽少但主键值彼此不相邻 → 聚簇页随机 */
```

如果二级索引列与主键**不相关**（`city` 与自增 `id` 基本无关），那么连续扫 1000 条二级记录，就是 1000 次落在不同聚簇页上的随机访问。缓冲池命中率好时是内存随机访问，差时就变成 1000 次随机 I/O。我经手过的一次慢查询：走索引、扫描行数不多、却跑了 40 秒，最后定位是二级索引顺序扫 + 回表随机读把缓冲池 churn 到崩，`EXPLAIN` 完全看不出来。

由此能推出三条在评审时直接能用的规则：
- **覆盖索引**（`Using index`）：`prebuilt->need_to_access_clustered = false`，整段回表消失，只剩顺序扫。代价是索引变宽、维护成本上升。
- **ICP**（`Using index condition`）：5.6 起 server 层把 `pushed_idx_cond` 挂到 `prebuilt->idx_cond`，`row_search_idx_cond_check()` 在**回表前**判定。它能救的是「条件可用二级索引列判断、但不足以形成索引前缀」的那部分行，省的是回表次数与 server/引擎之间的行搬运，**不是**减少索引扫描行数。
- **MRR**（`Using MRR`）：`handler::multi_range_read_*` 把收集到的主键先排序再批量取，把随机回表近似转成按主键顺序的回表。代价明码标价：额外排序缓冲、以及必须攒够一批才能开始读带来的延迟。

把这三条放一起看，是第 1 篇「handler 稳定接口 vs 跨层联合优化」的具体化：**ICP 和 MRR 都是在 server/引擎边界上开的洞**，用来补回被接口隐藏的信息。这也解释了为什么 `EXPLAIN` 里它们的名字带着 `Using ...`——它们是执行计划的附加能力，不是优化器天然能推导的东西。

## 六、页分裂：索引维护的暗账

索引是「第二份有序数据」，插入就要维护有序性：

```cpp
/* btr0btr.cc :: btr_page_split_and_insert() —— 简化 */
if (page_has_space_after_reserve(...)) { /* 页内插入，PAGE_DIRECTION 记录方向 */ }
else {
    /* 分裂：约按记录数/空间取分裂点，申请新页，改 FIL_PAGE_PREV/NEXT，
       向父节点插入 node_ptr；父节点满则递归向上 */
}
```

顺序插入时 `PAGE_DIRECTION` / `PAGE_N_DIRECTION` 让 InnoDB 走顺序优化路径，页利用率高、分裂少；随机主键则不断命中随机页，反复分裂、留下半满页与碎片，并且每次分裂都要改父节点、记 redo。这就是第一篇「UUID 换自增 ID 吞吐涨 3 倍」的完整机制链：**随机主键 → 页分裂 → 碎片 + 写放大 + 缓冲池有效容量下降**，不是玄学的"UUID 比较慢"。

## 七、架构师视角

1. **每个索引都是一份需要维护的排序数据。** 建索引前把三笔账算清楚：写路径多一棵 B+树（写放大）、多占缓冲池与磁盘、多一次统计信息与优化器选错的机会。「加个索引试试」是最贵的调试手段。
2. **识别随机化的转折点。** 二级索引顺序扫 → 回表随机，是 OLTP 慢查询最常见的相变点。看执行计划要盯着「顺序在哪一步被打断」，而不是只看 `type` 列是不是 `ref`/`range`。
3. **优化发生在边界，代价也发生在边界。** ICP 省回表但只覆盖可下推条件；MRR 换顺序但引入攒批延迟；覆盖索引彻底免回表但把成本转嫁给写路径。凡是在分层边界上补的优化，都要问一句「信息从哪来、支出记在谁头上」。
4. **页级参数比算法更值得调。** 扇出决定树高，树高决定点查的页访问次数；页大小决定分裂频率与缓冲池粒度。这些是能写进容量模型的量，而「B+树比哈希好」这种结论在生产上几乎没有行动价值。
5. **可观测性要覆盖到边界之下。** `EXPLAIN` 只到优化器；`Handler_read_%` 能看出回表次数；`SHOW ENGINE INNODB STATUS` 的 `B-tree`/`buffer pool` 段与 `information_schema.innodb_buffer_pool_stats` 才照到页这一层。三层镜子缺一层，就会把「索引走了但缓冲池在抖动」误判成 SQL 没写好。

## 八、下一篇预告

这一篇在第 4 步「MVCC 可见性」处只用了一行 `trx_undo_prev_version_build()` 就带过，那正是下一块要展开的地方：**事务与 MVCC 可见性**——`trx_t` 与 `ReadView` 的 `m_ids`/`min_trx_id`/`max_trx_id` 判据、`DB_TRX_ID` 与 `DB_ROLL_PTR` 组成的版本链、undo 页里前版本的构造、RC 与 RR 在「ReadView 何时生成」上的分岔，以及第 2 步那个 `lock_clust_rec_read_check_and_lock` 在什么情况下才真正加锁。读完它，就能把「一致性读为什么不加锁」和「快照读怎么会读到旧值」讲成同一件事。
