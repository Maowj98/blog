---
aliases: ["/redis/skiplist-source/"]
weight: 3
title: "Redis 源码解析（三）：跳表——为什么 zset 放弃了红黑树"
date: 2026-12-02 09:10:00
description: "以 t_zset.c 的 skiplist 实现为主线，拆解 Redis 有序集合为什么选概率结构而不是平衡树：分层索引如何换来范围查询的顺移优势、随机层数的数学期望、以及 ZRANGEBYSCORE 不带 LIMIT 在生产上踩过的坑。"
categories: [Redis]
tags: [Redis, 源码解析, 跳表, zset]
---

## 一、一个被问烂了、但没人答对的问题

面试里"Redis 为什么用跳表不用红黑树"几乎是必考题，标准答案通常是"跳表实现简单"。这话没错，但只说到了表层。做了这么多年系统设计，我的体会是：**数据结构的选择从来不是比渐近复杂度，而是比访问模式**。Redis 官方文档里 antirez 的原话值得抄进笔记：跳表在平均情况下和平衡树同为 O(log N)，但 zset 的核心操作不是"查一个点"，而是"查一段区间"——`ZRANGE`、`ZRANGEBYSCORE`、排行榜的"我前面 50 名是谁"。

红黑树做范围查询要走中序遍历，找到起点后每前进一名就要在树里找前驱/后继，指针跳转对 CPU 缓存极不友好；而跳表找到起点之后，**顺着最底层的有序链表一路向右就完事了**——找点是 O(log N)，顺移是 O(1) 每步。zset 的流量画像里范围查询占大头，这一个差异就定胜负。

还有一个更工程化的原因，后面讲源码时会看到：跳表的插入/删除只动局部指针，不需要旋转和重新平衡。这个性质在单机是"代码简单"，在分布式系统里就是"好做并发控制"——LevelDB/RocksDB 的 memtable、HBase 的内存层，清一色跳表，同一个逻辑。

## 二、结构：一个头节点 + 随机高度的塔

`t_zset.c` 里的定义比 `dict.h` 短得多，但每个字段都有故事：

```c
typedef struct skiplistLevel {
    struct skiplistNode *next;   /* 右指针 */
    unsigned long span;          /* 到 next 跨过了多少个底层节点 */
} skiplistLevel;

typedef struct skiplistNode {
    sds ele;                     /* zset 没有独立 value——复用 SDS，第一篇讲过 */
    double score;
    struct skiplistNode *backward; /* 反向指针：支持 ZREVRANGE 从尾往回走 */
    skiplistLevel level[];       /* 柔性数组，本节点有几层就占几层 */
} skiplistNode;
```

三个容易被忽略的细节：

1. **没有 value 字段**。`zadd key score member` 里 member 就是值本身，直接复用 SDS。这提醒我们：容器设计要贴着领域语义裁剪，zset 从需求上就不是 map。
2. **`span` 字段**。每层指针附带"我跨过了几个节点"，累加沿途 span 就能在 O(log N) 内算出某成员的**排名**（`zrank` 的底层）。红黑树要维护子树大小才能做到这件事，每次旋转都得修；跳表只在插入/删除时沿着 update 路径重算 span——**把维护成本从每次结构性变动摊薄到查找路径上**，这是概率结构才有的从容。
3. **`backward` 单链**。只有每个节点一个反向指针（不是每层都有），因为反向遍历只需要走最底层。`ZREVRANGE` 先定位尾部再一路 backward，代价和对向完全对称。

层数怎么定？看这个函数：

```c
int zslRandomLevel(void) {
    int r = rand();
    for (int i = 0; i < (ZSKIPLIST_MAXLEVEL - 1); i++)
        if ((r & 0x3F) < ZSKIPLIST_P * 0x3F)  /* P = 0.25 */
            height += 1;
    return height;
}
```

每层以 1/4 概率向上生长，期望层数 1/(1-P) ≈ 1.33，最大 64 层。P=0.25 而不是论文里常见的 0.5，是 Redis 5.0 后调的：**层数少一半，内存省下来（每层 16 字节指针+span），查找只慢约 25%**——对缓存场景，内存单价永远比 CPU 周期贵。又是一个"每个字节都斤斤计较"的决定，和 SDS 一脉相承。

## 三、插入：一个 update 数组讲完整个算法

跳表的插入是它"简单"二字的全部底气：

```c
zskiplistNode *zslInsert(zskiplist *zsl, double score, sds ele) {
    zskiplistNode *update[ZSKIPLIST_MAXLEVEL], *x;
    unsigned long rank[ZSKIPLIST_MAXLEVEL];
    x = zsl->header;
    for (i = zsl->level - 1; i >= 0; i--) {   /* 从最高层往下逐层下降 */
        rank[i] = i == (zsl->level-1) ? 0 : rank[i+1];
        while (x->level[i].next && (score 小于 next || score相等 && ele 字典序小于 next)) {
            rank[i] += x->level[i].span;      /* 累加跨过的节点数 */
            x = x->level[i].next;             /* 同层右冲 */
        }
        update[i] = x;                        /* 记下每层的落点 */
    }
    int level = zslRandomLevel();             /* 掷骰子决定新节点多高 */
    if (level > zsl->level) {                 /* 抽到超高层：header 补齐塔尖 */
        for (i = zsl->level+1; i < level; i++) rank[i] = 0, update[i] = zsl->header;
        zsl->level = level;
    }
    x = zslCreateNode(level, score, ele);
    for (i = 0; i < level; i++) {             /* 每层头插进 update[i] 之后 */
        x->level[i].next = update[i]->level[i].next;
        update[i]->level[i].next = x;
        x->level[i].span = update[i]->level[i].span - (rank[0] - rank[i]);
        update[i]->level[i].span = (rank[0] - rank[i]) + 1;
    }
    /* 没覆盖到的层：span += 1（凭空多了一个节点，只改计数不改指针）*/
    ...
}
```

整个过程只有两拍：**自上而下找落点、自下而上接指针**。没有旋转、没有变色、没有"case 1 到 case 3"。删除同理——把每层的 `update[i]->next` 跳过被删节点即可。我带团队做存储引擎时对比过：一套红黑树带测试要 600 行，跳表 150 行，而且跳表的 bug 都出在 span 记账上，不会出在"树平衡被破坏"这种整体性灾难上。**可局部验证的算法，工程风险天然低一档。**

顺带一个必须知道的语义细节：同 score 的节点按 member 的**字典序**排（比较条件里那半个 `||`）。排行榜上 100 分的一万人谁排前面？字典序。如果你的业务需要"先达者靠前"，zset 给不了，得把时间戳编码进 score 低位——这是我们真实踩过的坑，面试也常被拿来区分"用过"和"读懂过"。

## 四、范围查询：慢查询报告里的常客

`ZRANGEBYSCORE key 0 +inf` 的实现路径是：`zslFirstInRange` 沿跳表下降到第一个 ≥ min 的节点（O(log N)），然后**沿底层 next 逐个右移**直到 > max。前半段优雅，后半段是线性的——这就是生产事故现场：

```
ZRANGEBYSCORE:latency → 单命令 4.8s，慢查询榜首
```

我们一个风控场景把 zset 当时间窗队列用，成员涨到 900 万，`ZRANGEBYSCORE` 不带 LIMIT 一次拉全量，Redis 单线程直接停摆近 5 秒，故障复盘时监控上那条毛刺和上一篇 dict 讲的"一次性 rehash 停顿"长得一模一样。修复方案也是分层三板斧：

1. **必须带 LIMIT**——但注意 `zslGetRangeByScore` 的实现是**先扫过 offset 个节点再开始收集**，`LIMIT 1000000 10` 依然要线性跳过一百万个节点，深分页在跳表里同样无解；
2. **游标化**：用 `(score, member)` 做水位线，下次查询从水位线之后开始，把 offset 变成 0；
3. **拆桶**：按时间把大 zset 切成小时级小 key，MPOP 思路，范围再大也只碰热桶。

zset 是 O(N) 命令重灾区这一事实，本质是它"有序 + 顺移"的设计红利反过来咬人：**数据结构为范围扫描优化的那部分，恰好是无 LIMIT 全量扫描能打死你的那部分**。

## 五、小 zset 不用跳表：listpack 的性价比转身

`OBJ_ENCODING_SKIPLIST` 不是 zset 的唯一形态。元素少且短（默认 ≤64 个、单元素 ≤64 字节）时，zset 用 **listpack** 编码：一块连续内存，score-member 成对存放，查找靠 `lpFindZrangebyScore` 线性扫。超过阈值才整体转成 `dict + skiplist` 双结构（dict 管 O(1) 按 member 查 score，skiplist 管排序）。

这是 Redis 3.2 用 ziplist 换来的老设计，背后的账很清楚：**几十个元素的跳表，指针散落的缓存 miss 比连续内存的线性扫描还慢**——log N 是给 N 大准备的，N 小的时候常数项才是主人。而且小 zset 转大 zset 是低频事件，一次性转换成本可以接受。做容量设计时我常引用这条：**渐进复杂度只回答规模问题，选型还要回答"典型请求长什么样"**。绝大多数排行榜、时间窗场景，zset 一辈子停留在 listpack 编码，Redis 却为"长大"那一天把退路修好了。

## 六、架构师视角

1. **为访问模式选结构，不为教科书选结构。** zset 的读画像（范围查询为主）决定了跳表赢红黑树；换成纯点查场景，哈希或 B 树又是别的天下。先画流量画像，再谈数据结构。
2. **概率结构是被低估的工程武器。** 放弃严格平衡、换取局部修改与期望复杂度，这个思路在分布式里走得更远：一致性哈希的虚拟节点、LevelDB 的 memtable、甚至布隆过滤器，全是"用概率换简单"。
3. **把 O(N) 出口全部设卡。** zset 提供全量范围能力的同时，文档和监控都在教人带 LIMIT。暴露危险能力的接口，必须配套护栏（慢日志、maxmemory、client-output-buffer）——中间件的职责边界是"给你自由，但不给你裸奔"。
4. **为小对象省内存、为大对象留退路。** listpack→skiplist 的编码切换，和 SDS 五种头、dict 渐进缩表是同一套哲学：Redis 的性能不是单点优化，是对"规模变化"全程有预案。

## 七、系列预告

到这里，Redis 三大基础容器（字符串、字典、有序集合）的源码讲完了。下一篇跳出具体结构，讲贯穿所有键值设计的**对象系统**：`redisObject` 的 type/encoding 分离为什么值得抄进业务框架、引用计数与 LRU 的 3 比特近似计数、以及 `OBJ_ENCODING_*` 十种编码之间的转换触发条件——看懂它，你才明白 `DEBUG OBJECT` 和 `OBJECT ENCODING` 这两个命令背后完整的状态机。之后依次是：事件循环 ae.c → RDB/AOF 持久化 → 主从复制。
