---
aliases: ["/redis/object-encoding-source/"]
weight: 4
title: "Redis 源码解析（四）：对象系统——type 与 encoding 分离换来的一生自由"
date: 2026-12-04 09:00:00
description: "以 object.c / redis.h 为主线，拆解 redisObject 的 type/encoding 双层抽象：为什么命令语义要依赖编码、十种 OBJ_ENCODING 之间的转换触发条件与不可逆点、refcount 与 LRU 3 比特近似淘汰的设计账本，以及这套抽象值得抄进业务框架的理由。"
categories: [Redis]
tags: [Redis, 源码解析, 对象系统, redisObject]
---

## 一、所有键值对的头两行代码

前三篇讲的 SDS、dict、跳表，都是"结构"。但你在生产里敲下的每一条命令，操作的从来不是裸结构，而是结构的包装——`redisObject`。它只有六个字段，却是 Redis 整个内存模型的枢纽：

```c
typedef struct redisObject {
    unsigned type:4;        /* 5 种类型：string/list/hash/zset/set */
    unsigned encoding:4;    /* 11 种编码：OBJ_ENCODING_* */
    unsigned lru:LRU_BITS;  /* 24 bit：LRU 时钟或 LFU 元数据 */
    int refcount;           /* 引用计数 */
    void *ptr;              /* 指向真正的数据结构 */
} robj;
```

位域抠到比特：type 4 bit、encoding 4 bit、lru 24 bit，加指针和计数，一个对象头 16 字节。做中间件的人看到这种定义会会心一笑——**每个字节都是成本**，和前四篇的哲学一脉相承。但真正值得讲的是前两个字段的关系。

## 二、type/encoding 分离：一次教科书级的抽象

type 是**对外语义**——`TYPE key` 返回它，决定你能对它敲哪些命令；encoding 是**对内实现**——`OBJECT ENCODING key` 返回它，决定数据在内存里长什么样。同一个 type 可以骑在多种 encoding 上：

```
type=string  →  int / embstr / raw
type=list    →  listpack / quicklist
type=hash    →  listpack / hashtable / intset(独立)
type=zset    →  listpack / skiplist
type=set     →  intset / listpack / hashtable
```

这个分离换来三样东西，每样都在生产上兑现过价值：

**1. 编码对小对象可以完全不同。** 一个存了 3 个元素的 hash，encoding 是 listpack——一块连续内存顺序存放 field-value，查找靠线性扫描。上一讲跳表时说过：N 小的时候常数项是主人。type/encoding 分离让"小对象省内存、大对象换复杂度"成为可插拔策略，业务代码（命令实现）只需要在个别地方 `if (encoding == ...)` 走快路径。

**2. 结构升级不破坏 API。** Redis 7.2 把 hash 的小编码从 ziplist/整型数组统一成 listpack，7.4 又把大 hash 的 dict 换成 hashtables（打包哈希，内存近乎腰斩）。对外 `HGET/HSET` 语义纹丝不动。**如果 type 和实现绑死，这类优化就变成兼容性灾难**——这是我评估任何存储系统抽象层的第一条标准。

**3. 命令可以针对编码做微优化。** 举一个源码里的真实例子：`STRLEN` 对 embstr 编码可以直接返回预记录的长度且永不失败，而 raw 编码在 SDS 分配失败时要回 512MB 上限错误；`HINCRBY` 在 listpack 编码上找到 entry 后可以原地改写数字，省掉一次解序列化。抽象没有付出"一刀切"的代价，因为命令层被允许**看穿**编码。

## 三、编码转换：单向门与后悔药

编码不是定终身，而是随数据生长切换。触发条件全在 `object.c` 的阈值检查里，默认值写在 `redis.conf`：

```
hash-max-listpack-entries 128   hash-max-listpack-value 64
zset-max-listpack-entries 128   zset-max-listpack-value 64
list-max-listpack-size 128
set-max-intset-entries 512
proto-max-bulk-len 512mb        /* raw SDS 的上限 */
```

以 hash 为例，`HSET` 路径上的检查（`hashTypeTryConversion` / `hashTypeTryConversionField`）逻辑是：每次写入后看 `哈希表大小 > entries 阈值` 或 `任一字段长度 > value 阈值`，是则 `hashTypeConvert` 整体重建为 hashtable。我把它总结成三条工程军规：

1. **转换是 O(N) 的，且发生在写入路径上。** 一个百万字段的 hash 不会有事（早就是 hashtable），但一个从 128 涨到 129 个字段的 hash，那一笔 `HSET` 要背下整个重建的成本——微秒级，无感。真正要防的是**批量灌数据绕过阈值设计**：pipeline 里 100 万个字段写同一个 key，前 128 个之后每次插入都在大表上操作，成本可控；反例是把 listpack 阈值调大到一个不合理值（比如 10000），那线性扫描的 field 查找会真的慢给你看。**默认值是踩坑踩出来的，动阈值前先想清楚访问模式。**
2. **有的门是单向的。** intset 元素一旦超出 `INT64_MAX` 转 hashtable 后**不会转回**；ziplist→quicklist、listpack→hashtable 都不回退。Redis 7.0 之后 `hash-max-listpack-entries` 动态调整功能（`HSET` 后检测）依旧只升不降，因为回退意味着再次 O(N) 重建，而"变小又变大"的抖动在生产里只该出现在事故报告里。
3. **string 的三档是另一个维度。** `tryObjectEncoding` 在 SET 时自动判断：整型且 |v|<10000 用共享整数对象（零分配）；≤44 字节用 embstr（robj 与 SDS 一次 malloc、只读）；否则 raw（两次 malloc、可原地改）。44 这个数字是 jemalloc 96 字节规格里塞下 robj(16)+sdshdr8 头的结果——**阈值背后永远是分配器的粒度**，这件事值得写进任何自研存储的设计文档。

embstr 只读这个性质还埋着一个细节：`APPEND key x` 对 embstr 的处理是**先整个转成 raw 再追加**——一次分配、不可增长的结构，天然不适合变更路径。命令改了编码语义，编码就得换，这种"诚实的降级"比假装支持要好。

## 四、refcount：为"借出"设计的引用计数

```c
robj *dupStringObject(const robj *o) { ... }  /* 浅拷贝不复制 SDS */
o->refcount++;                                 /* tryObjectEncoding 命中共享整数 */
decrRefCount(o); /* 归零才 free；命令里常配合 incrRefCount 在 reply 队列持有一份 */
```

Redis 的 refcount 不是为"共享所有权"（那是 C++ shared_ptr 的故事），而是为**生命周期借出**：对象存在 dict 里，但要把指针塞进回复队列、事件队列、复制缓冲区——这些异步消费者不能持有裸指针。`incrRefCount` 就是"借据"，消费完 `decrRefCount` 归还。共享整数（`SHARED_INT_MAX`）和共享空对象是它的第二用途：一万个 key 存 0~9999 的整数值，字典里躺着一万个指向同一批只读 robj 的指针，内存直接省掉对象头加 SDS 的整份开销。

带团队做对象池或缓存组件时我常抄这条：**引用计数只解决"谁最后用完后负责清理"，别拿它做跨线程共享**——Redis 单线程，refcount 的增减无需原子指令，这不是疏忽，是设计。

## 五、24 bit 的 lru：一场精确与内存的交易

`lru` 字段最常被问，也最常被答错。`maxmemory-policy` 为 `allkeys-lru` 时它存最近访问时间的**低 24 位秒数**（`LRU_CLOCK` 每 100ms 更新一次），`allkeys-lfu` 时前 16 bit 存访问分钟数、后 8 bit 存对数递增的计数器。淘汰时 `estimateObjectIdleTime` 把 24 位回卷还原成真实空闲时间。

为什么 24 bit 而不是精确时间戳？**省内存。** 每个对象头省 4 字节，1 亿个键就是 400MB——对按 GB 计费的缓存集群这是真金白银。代价是**近似 LRU**：淘汰时随机采样 `maxmemory-samples`（默认 5）个键，踢掉最久未访问的那个，不是全局精确 LRU。Redis 4.0 引入 LFU 后，`lfu_log_factor` 让计数器对数增长（访问一百万次才到 255），防"热点刷满后永不淘汰"。antirez 做过模拟：samples=10 时近似 LRU 的命中率已经非常贴近精确 LRU——**采样近似换来的内存与实现收益，远大于零点几个百分点的命中率损失**，这笔账在缓存系统里几乎永远成立。

## 六、架构师视角

1. **对外语义与对内实现分离，是中间件长期演进的许可证。** Redis 十年换了四次编码（ziplist→listpack、dict→hashtables），命令 API 一天没变过。业务框架同理：领域模型与存储模型分层，不是为了"架构好看"，是为了三年后换实现时不用重写业务。
2. **阈值即架构。** listpack/hashtable 的分界、embstr 的 44 字节、intset 的 512 元素，全是"规模决定最优解"的显式编码。设计容量策略时先回答"典型对象多大、怎么生长"，再把答案写成阈值，而不是拍一个"支持任意大小"。
3. **不可逆的升级要做，抖动的回退不要做。** 单向门的设计（只升不降）看着不优雅，实则是把 O(N) 重建的成本锁死在"成长"这个低频事件上。任何"自动优化"如果可能被负载抖动反复触发，它就是潜在的稳定性事故源。
4. **近似算法是省内存的正当性来源。** 24 bit LRU + 采样淘汰，用一个可量化的精度损失换系统性的资源节省。给团队定淘汰/限流/去重策略时，先算精确方案的账单，再谈近似方案的误差——大多数时候账单会替你做完决定。

## 七、系列预告

对象系统讲完，Redis 的"静态内存模型"就齐了：SDS 装字节、dict 装键值、跳表装排序、robj 统管它们的一生。下一篇开始讲"动"的部分——**事件循环 ae.c**：单线程如何同时驱动客户端、定时器和文件事件，epoll 封装之外那个 1ms 精度 timer 的妙用，以及 BeforeSleep/AfterSleep 钩子如何撑起 AE 与 IO 线程的协作。之后依次是：RDB/AOF 持久化 → 主从复制。
