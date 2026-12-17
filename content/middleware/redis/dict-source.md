---
aliases: ["/redis/dict-source/"]
weight: 2
title: "Redis 源码解析（二）：dict 渐进式 rehash——把一次停顿拆进一万个请求里"
date: 2026-12-01 09:30:00
description: "以 dict.c 为主线，拆解 Redis 字典的双表结构与渐进式 rehash：为什么单线程必须 incremental、rehashidx 如何推进、请求路径上的每一步如何被'顺路'搬一桶，以及 serverCron 兜底的设计哲学。"
categories: [Redis]
tags: [Redis, 源码解析, dict, 数据结构]
---

## 一、先想清楚问题：扩容为什么会"卡"

上一篇讲 SDS，我们把最底层的字符串拆完了。这一篇往上走一层，讲 Redis 最核心的容器——`dict`。所有键值对最终都落在这个字典里，它的性能直接决定了 Redis 的吞吐下限。

哈希表扩容（rehash）是所有哈希实现的必经之路：负载因子超标，就得申请一张更大的表，把旧表的 key 逐个重新哈希、搬过去。教科书做法是一次性搬完。听起来没问题——搬 1000 万个 key 而已，能慢到哪去？

问题就出在**搬的那一瞬间**。假设一次全量 rehash 需要 500ms，Redis 是单线程的（这里先不讨论 IO 线程的读写分离，核心逻辑仍在主线程），这 500ms 里：

- 所有客户端请求排队，超时、连接堆积、监控上就是一条毛刺；
- 主从复制的心跳、`expire` 的主动过期检查全部停摆；
- 更糟的是连锁反应——下游超时重试，恢复瞬间流量翻倍，再来一轮。

我在做交易类系统时最怕的就是这种"可预期的不可用"：你知道 GC 或 rehash 每隔几分钟必卡一次，且无法避免。**渐进式 rehash 的本质，不是优化搬表速度，而是把"一次不可控的停顿"改造成"一万个可控的小步骤"**。这个思路在容量规划、数据迁移、索引重建里反复出现，值得单独写一篇。

## 二、双表结构：rehash 的前提是"回得去"

`dict.h` 里最显眼的是这个字段：

```c
typedef struct dict {
    dictEntry **tab;          /* 兼容指针，指向当前正在使用的表 */
    dictEntry **ht_table[2];  /* 两张哈希表：ht[0] 旧表，ht[1] 新表 */
    unsigned long ht_used[2];
    long rehashidx;           /* rehash 未完成时为旧表已处理到的桶，-1 表示未进行 */
    ...
} dict;
```

两张表，`ht[0]` 是当前表，`ht[1]` 是扩容时申请的新表（大小是第一个 ≥ 所需容量的 2 的幂）。关键设计：**rehash 期间两张表同时存在且都合法**。这带来两条必须想清楚的规则：

1. **写**：新 key 只插入 `ht[1]`——避免往旧表插了还得再搬一遍；
2. **查/删**：先找 `ht[0]`，找不到再找 `ht[1]`——因为 key 可能已经搬过去了。

`dictFind` 的源码里就是这样一个循环：

```c
while (d->rehashidx != -1) {
    // 先查旧表当前桶之前的已搬部分之外...
    // 再查 ht[1]
}
```

很多面试答案只说"查两张表"，但真正的问题是：**rehash 进行中，`dictSize` 算谁的？游标迭代（`dictScan`）怎么办？** Redis 的答案是尺寸两表相加；`dictScan` 用反向二进制递增的游标算法，配合 `rehashidx` 判断当前桶是否已搬走，保证 rehash 期间既不重也不漏。这种"在动态迁移中的数据上保持迭代语义"的严谨度，业务系统里做在线分表迁移时可以直接借鉴。

## 三、rehashidx：一个游标把 O(n) 切成 O(1)

开始 rehash 时，`_dictExpand` 申请新表、置 `rehashidx = 0`，然后每处理一个桶就把 `rehashidx` 往前挪一格：

```c
int dictRehash(dict *d, int n) {
    if (!dictIsRehashing(d)) return 0;
    while (n--) {
        if (d->rehashidx == (long)d->ht_size_exp[0]) { /* 搬完 */
            d->rehashidx = -1;
            return 0;
        }
        // 遍历 ht_table[0][rehashidx] 的冲突链，
        // 逐个头插进 ht_table[1] 的新位置
        d->rehashidx++;
    }
    return 1; /* 还没搬完 */
}
```

每次调用搬 `n` 个桶，工作量恒定、可预算。那么 `n` 次调用由谁发起？两个来源，这是整套机制最精彩的部分。

**来源一：请求路径顺带推进。** `dictAdd`、`dictFind`、`dictDel` 内部都会调 `_dictRehashStep(d)`——即 `dictRehash(d, 1)`，每次只搬一桶。也就是说，客户端的每一次 `GET`/`SET`，都在"顺手"帮 Redis 完成搬家。流量越大，搬家越快——**负载本身就是完成迁移的动力**，这是把系统压力转化为迁移进度的经典手法。

**来源二：定时任务兜底。** 问题来了：如果 rehash 时几乎没流量（比如大 key 删除后只剩字典空壳，或低峰期恰好触发扩容），难道一直挂着两张表？Redis 7.x 的答案在 `dict.c` 的 `dictResumeCron` / `dictRehashCron`：serverCron 每 100ms 遍历全局登记中的所有字典，对正在 rehash 的字典做**时间片搬运**：

```c
do {
    start = timeStartUsec();
    dictRehash(d, 100);          // 每轮最多搬 100 桶
    elapsed = ...;
} while (elapsed < DICT_DEFAULT_RESUME_INTERVAL /*1ms*/
         && still rehashing);    // 单轮最多占 1ms
```

注意这个双重限额：每轮 100 桶 + 最多 1ms。旧版本里对应的常量是 `DICT_INCREMENTAL_REHASH microseconds`，本质一样——**定时兜底的每一步也要给主线程让路**。单线程模型里没有"抢占"，任何后台任务都必须自律地控制单次占用时长，否则 `latency-monitor` 里那条 `cron latency` 会替你难看。

## 四、什么时候触发 rehash：负载因子之外的细节

`_dictExpandIfNeeded` 的触发条件在 `dict.c` 里写得非常克制：

```c
if (d->ht_used[0] >= dictsz) {
    if (d->paused_rehash == 0)
        dictExpand(d, slot);     // 负载因子 ≥ 1：扩容
    else
        return DICT_ERR;         // fork 期间禁止扩容！
}
else if (used * 5 >= size * 3)   // RDB/AOF 重写期间：阈值放宽到 3/5...
```

两个容易被忽略的工程细节：

1. **`dict_can_resize` 开关**。BGSAVE fork 出子进程后，写时复制（COW）意味着主进程每改一页内存就多复制一页。此时若放任大字典扩容 rehash，会把整张表的页面"摸"一遍，COW 内存翻倍——历史上 Redis 内存翻倍事故的一大来源。所以 `rdb.c` 在 fork 前会设 `dict_can_resize = 0`，宁可让你 O(n) 冲突链变长，也不让你搬表。
2. **缩表同样渐进**。Redis 7.x 加了 `dictShrinkIfNeeded`，删除大量 key 后把表缩小回合理尺寸，走的还是同一套 `rehashidx` 机制。**会扩容的系统很多，记得回收且回收也做渐进的很少**——这一点我们的缓存中间件里就没人做过，值得抄。

## 五、架构师视角：这套机制教了我们什么

1. **停顿是设计问题，不是性能问题。** 单机 500ms 的 rehash 看似无解，但换个目标函数——从"最快搬完"改成"任何一步都不超过 1ms"——方案立刻浮现。做架构时先改约束，再找解。
2. **让正常流量承担迁移工作，定时器只做兜底。** 请求驱动 + cron 补刀的混合模型，我在在线改表（gh-ost 风格）、双写迁移里都复用过。纯 cron 驱动的问题是低峰期迁移和低峰期业务抢资源；纯请求驱动的问题是"没有请求就永远迁不完"。两者合体才闭环。
3. **迁移期必须定义清楚读写语义。** 双表并存时"写新读旧、查两张表"这套规则如果不想透就上线，数据一致性事故是必然的。任何在线迁移方案，先写语义文档，再写代码。
4. **给危险期加闸。** `dict_can_resize` 与 fork 的配合说明：中间件作者对"什么时刻绝不允许什么操作"有明确认知。我们的系统里，大促前锁配置、发布窗口禁 DDL，是同一个思想。

## 六、系列预告

dict 解决的是"找得到"，下一篇讲 zset 的**跳表（skiplist）**：为什么 Redis 选跳表而不是红黑树或 B+ 树？`ZRANGE` 这种大范围顺序访问，恰好是跳表 O(log N) 查找 + 链表式顺移的主场——而 `ZSET` 也是线上慢查询重灾区，看懂源码就知道 `ZRANGEBYSCORE` 不带 LIMIT 有多危险。之后依次是：对象系统与编码转换 → 事件循环 ae.c → RDB/AOF 持久化 → 主从复制。

读 `dict.c` 建议带着一个问题去 gdb：在一个有 100 万 key 的字典上疯狂 `SET`，单步看 `rehashidx` 怎么一格一格往前走——你会亲眼看到"搬家"这件事藏在每个请求的尾巴里。
