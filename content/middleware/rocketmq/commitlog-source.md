---
weight: 1
title: "RocketMQ 源码解析（一）：消息存储——CommitLog 把所有队列混写一条文件的那场豪赌"
date: 2026-12-22 21:55:00
description: "RocketMQ 源码系列开篇总纲：从 SendMessageProcessor → CommitLog.asyncPutMessage 的写入主干，讲清「所有队列混写一条 CommitLog」这一反范式设计的代价与收益；再拆解 MappedFile 的 mmap 环形分段、BLANK 对齐、自旋锁与堆外写池、ConsumeQueue 20 字节定长索引与 ReputMessageService 异步派发、IndexFile 哈希桶，以及分段文件删除的粒度陷阱——先把坐标系立起来。"
categories: [RocketMQ]
tags: [RocketMQ, 源码解析, CommitLog, ConsumeQueue, MappedFile, mmap, 消息队列]
---

## 一、开篇先立坐标系：一个设计决策决定了后面六篇

做过消息队列选型的人大概都被问过同一个问题：RocketMQ 和 Kafka 到底差在哪。答案不在 TPS 报表里，在一个更朴素的决策上——**日志怎么切**。Kafka 的答案是「一个 partition 一个 log」，逻辑隔离物理也隔离；RocketMQ 的答案是「一个 broker 一条 log」，逻辑隔离只体现在一张索引表上。

这个决策不是拍脑袋来的。RocketMQ 诞生在阿里，面对的是电商场景：几千上万个 topic，每个 topic 的量都不大，但机器就那么多。如果按 Kafka 那样一队列一文件，几千个队列同时往各自的日志文件里追加，机械盘的寻道时间会被瞬间放大成随机写——**吞吐量直接崩到磁盘物理极限以下**。所以 RocketMQ 的选择是：所有消息不管来自哪个 topic、哪个队列，统统按到达顺序写进同一条 CommitLog。写盘永远是顺序的，磁盘带宽被打满，几千个 topic 和十个 topic 的写成本几乎一样。

代价呢？代价被推迟到读路径和空间治理上，这也是这一系列后面几篇要一笔一笔记的账。我这些年评审架构时有个习惯：**看到任何「把 N 份成本合并成一份」的设计，第一反应不是叫好，而是问那 N 份成本去哪了**。CommitLog 把 N 个队列的写成本合并成一条顺序写，那 N 份读成本就化整为零进了索引层和清理层。

先给出一张全景图，后面所有细节都挂在这条主干上：

```
Producer → SendMessageProcessor.processRequest()
         → CommitLog.asyncPutMessage()          ← 写入主干，本篇第二节
         → MappedFile.appendMessages()          ← mmap 与分段，第三节
         → FlushRealTimeService / GroupCommitService ← 刷盘，第 2 篇
         → HAService                            ← 主从复制，第 2 篇
ReputMessageService（异步派发）
         → ConsumeQueue.dispatch()              ← 20 字节定长索引，第五节
         → IndexService.dispatch()              ← 按 key 的哈希索引，第六节
Consumer → PullMessageProcessor
         → ConsumeQueue 查 offset → CommitLog 随机读 ← 读路径，第四节
```

## 二、写入主干：asyncPutMessage 里没有魔法，全是纪律

Producer 发送后，Broker 侧 `SendMessageProcessor` 解析完请求头，最终落到 `DefaultMessageStore.putMessage()` → `CommitLog.asyncPutMessage()`。这个方法值得逐段读，因为它把「顺序写」这件事的工程纪律全暴露出来了：

```java
public CompletableFuture<PutMessageResult> asyncPutMessage(final MessageExt msg) {
    // 1. 前置校验：状态、topic 合法性、消息体大小、delay 时间合法性
    if (msg.getBody().length > maxMessageSize) return ...MESSAGE_BODY_SIZE_OVER;
    // 2. 加锁：整个 broker 同一时刻只有一个线程在算 nextOffset
    this.putMessageLock.lock();
    try {
        MappedFile mappedFile = this.mappedFileQueue.getLastMappedFile();
        // 3. append：由 AppendMessageCallback 序列化并写入 mmap 缓冲区
        result = mappedFile.appendMessage(msg, this.appendMessageCallback, putMessageContext);
        // 4. 文件写满 → 新建一个分段文件重试（不是截断！）
        if (result == END_OF_FILE) {
            mappedFile = this.mappedFileQueue.getLastMappedFile(defaultMapedFileSizeInitial);
            result = mappedFile.appendMessage(...);
        }
    } finally { this.putMessageLock.unlock(); }
    // 5. 出锁后立即 handleDiskFlush / handleHA —— 锁不含落盘！
}
```

**第 5 步是这个方法里最重要的架构决策**：全局锁只保护「算 offset + 写内存」，落盘和复制都在锁外做。原因很直白——如果锁里等 fsync，锁的持有时间从微秒级变成毫秒级，全局锁立刻变成整个 broker 的串行化瓶颈。这是所有高并发写入路径的通用范式：**锁只保护那个必须原子的序号分配，慢操作一定放锁外**。MySQL 第 5 篇 `ordered_commit` 的三段流水线（flush 持锁、sync 无锁、commit 无锁）是同一个思路的另一种实现，Kafka 的 `ProducerRequest` 在 ReplicaManager 里也是先 append 到内存日志再异步 wait。

锁本身还有个可选实现，藏在配置里：

```java
// DefaultMessageStore 构造时
if (messageStoreConfig.isUseReentrantLockWhenPutMessage()) {
    putMessageLock = new ReentrantLock();   // 低竞争：让出 CPU
} else {
    putMessageLock = new SpinLock();         // 高竞争：忙等，避免上下文切换
}
// SpinLock 内部还会检测锁持有时间超过 100μs 后自动降级为让出 CPU
```

看到这段代码我挺感慨。早期 RocketMQ 用的是 `synchronized`，压测发现临界区极短（纯内存拷贝）时，线程反复 park/unpark 的上下文切换开销比自旋还大，于是换成了自旋锁 + 超时降级的混合策略。**这是一个典型的「基准测试驱动的设计修正」——但请注意它的适用前提：临界区必须真的极短。**我见过有人把这个配置当成调优神器，在磁盘慢、临界区里混入了慢操作的实例上打开自旋锁，结果 CPU 直接被打满。锁的实现选择从来不是免费的午餐。

写满分段时 RocketMQ 不截断消息，而是写一条「空白记录」把剩余空间填掉：

```java
// AppendMessageCallback：剩余空间不足以放下本条消息
// → 写入 8 字节魔数 BLANK_MAGIC_CODE + 空间长度，本文件逻辑结束
// → 下一条消息从头开始写新文件，绝不跨界
```

这个「不跨界」的约束看着朴素，实际上定义了后面所有恢复与清理逻辑的边界（第三节、第七节都会回到这里）。

## 三、MappedFile：mmap、定长分段与一个精妙的文件名设计

CommitLog 和 ConsumeQueue 底层共用一套抽象 `MappedFile` / `MappedFileQueue`。它的核心是：

```java
// 默认 1GB 一个文件，文件名是「该文件起始偏移量」左补零到 20 位
// 例如 00000000001073741824 → 起始 offset = 1GB
this.file = ...;
this.mappedByteStore = map(file, MappedFile.this.filePos, fileSize, ...); // mmap
```

三个设计点值得说：

**其一，用 offset 而不是序号或时间戳命名文件。**这让「按 offset 定位文件」退化成一个字符串比较或者除法，恢复、查找、清理全部零成本。Kafka 用 base offset 命名段文件（同样思路），Etcd 用递增序号。**命名即索引**，这类设计在小处省大钱。

**其二，mmap 而不是 write 系统调用。**写入是 `System.arraycopy` 进映射内存，没有用户态/内核态拷贝；读取也是从映射内存直接切片。代价是脏页回写时机交给内核，以及进程崩溃时数据只到 page cache。这就引出配套的开关 `transientStorePool`——开启后写入先进堆外 DirectByteBuffer 数组，由 CommitRealTimeService 定期 commit 到 mmap，FlushRealTimeService 再 fsync。多一次内存拷贝，换来「写路径不受内核回写抖动影响」。这是拿延迟的确定性换吞吐，**默认关闭**，只有对 P99 毛刺敏感的场景才值得开。

**其三，恢复。**进程重启时 `CommitLog.recover()` 从最后一个分段文件尾部往前扫，靠消息里的魔数与长度字段（`MSG_MAGIC_CODE` / `BLANK_MAGIC_CODE`）逐条校验，找到最后一条完整消息的位置，把后面的垃圾截断。所以「不跨界写」的纪律在这里兑现了价值——**任何依赖顺序扫描做崩溃恢复的系统，都必须保证记录的自描述与对齐**。MySQL 第 4 篇里 redo 靠 group 头里的 magic 字段做同样的事，思路完全同构。

## 四、读路径：ConsumeQueue 用 20 字节把随机读买回来

现在来付第一节赊下的账。消息全混在一条 CommitLog 里，消费者要取「topic A 的 queue 3 的第 5000 条」怎么办？答案是 `ConsumeQueue`——一个纯索引文件，每条记录**定长 20 字节**：

```java
// ConsumeQueueStore 里的常量，定长是全部设计的前提
//  8 字节：在 CommitLog 中的 offset
//  4 字节：消息长度
//  8 字节：tag 的 hash code（用于消费端粗过滤）
private static final int CQ_STORE_UNIT_SIZE = 20;
// 每个 ConsumeQueue 文件 300000 条 = 5.72MB
```

为什么死磕定长？因为消费进度就是一个数字——offset。定长意味着 `第 N 条记录的物理位置 = N × 20`，一次除法直接寻址，不需要任何查找结构，不需要维护额外的 offset 映射表，消费者重启后只要能报出一个数字就能续读。**这是整个消息队列领域最划算的一笔设计**：用「索引条目定长」的简单性，换掉了「消费进度管理」这一整类难题。Redis 第 1 篇讲 SDS 时我说过类似的话——好的数据结构设计是让难题在物理层面根本不成立。

读一次消息的完整链路：`queueOffset / 20` 定位到 ConsumeQueue 的文件偏移 → mmap 读出 20 字节 → 拿到 CommitLog offset + size → 去 CommitLog 读整条消息。**第二步是顺序读，第三步是随机读**。这就是混写方案的真实代价：读性能依赖 CommitLog 的 page cache 命中率。生产上「消费者落后太多 → 索引指向的 CommitLog 已被内核换出 → 磁盘随机读打满 → 全 broker 抖动」就是这么来的。Kafka 因为一 partition 一 log，顺序读天然连续，反过来把代价放在了「topic 数量多时写变随机」上。**两个系统只是把同一份成本推给了不同的邻居。**

还有个细节：那 8 字节的 tag hash 是「粗过滤」——消费端拉到一批消息后先比 hash，不等就直接丢弃，不看消息体。真过滤是 Broker 侧的 SQL92 属性过滤（需要 `enablePropertyFilter`，代价是必须读消息体，性能断崖）。**永远不要在索引里放需要解码才能得到的字段**，这条纪律 RocketMQ 守住了。

## 五、ReputMessageService：异步派发的代价叫「最终一致」

ConsumeQueue 和 IndexFile 不是写入时同步构建的，而是由一个独立线程从 CommitLog 增量派发：

```java
// ReputMessageService.doReput()，一个死循环
dispatchFromThis = ...;  // 已派发到的 commitlog offset
SelectMappedBufferResult result = commitLog.getData(dispatchFromThis);
// 解析消息 → consumeQueue.dispatch(...)/indexService.dispatch(...)
reputOffset = result.getNextOffset();   // 派发位点前进
// 落后超过 1s 才短暂 sleep，否则自旋追赶
```

好处明显：写路径只干一件事（追加 CommitLog），索引构建的耗时不会传染给发送延迟；索引损坏时可以从这个位点重建（`cleanCommitLog` 与 `Rebuild` 工具）。坏处是**ConsumeQueue 的可见性天然滞后于 CommitLog**——`sendOK` 返回给客户端时，消息很可能还没进 ConsumeQueue，消费者这一瞬间是拉不到的。

监控项是 `DispatchBehindBytes`。我把它列为 broker 告警的必配项：一旦它持续增长，全集群会出现一种极难排查的症状——**发送成功、消息没丢，但消费者就是看不见**。曾经有一次线上大量出现「消息延迟几百毫秒」的工单，最后定位到是某个超大盘的 IndexFile 构建把派发线程拖住了。这类「异步派发链路上的背压」问题，根因永远在那一个 lag 指标上。

## 六、IndexFile：给「按业务 ID 查消息」买一张哈希表

运维和排查一定会问：这条订单的消息到底进没进来？CommitLog 没有业务语义，只能靠 `IndexService` 建的索引文件：

```
IndexHeader: 40B（beginPhysicalOffset / endPhysicalOffset / slotCount=5百万 / time / magic）
IndexHashSlot: 4 × 5,000,000  ——  哈希桶，存「最新一条索引的相对位置」
Index: 20B × 500,000 每条记录: keyHash(4) + phyOffset(8) + timeDiff(4) + preIndex(4)
```

哈希桶 + 冲突链，`preIndex` 把同桶的历史串起来，`timeDiff` 相对文件头时间存储省 4 字节。这是一个为「按 topic+key 或 uniqKey 查最近 N 条」定制的、固定大小、无需维护的索引——**它不承担业务查询，只承担可观测性**。设计上的克制值得学：不为此上二级索引、不做范围查询、不引入外部存储。给运维一个能用的最小能力，剩下的复杂度不进来。

## 七、清理：分段删除的粒度陷阱

空间治理由 `CleanCommitLogService` 负责，逻辑简单到近乎危险：

- 过期文件（`fileReservedTime`，默认 72 小时）在 `deleteWhen`（默认凌晨 4 点）删除；
- 磁盘水位到 `diskSpaceCleanForciblyRatio`（默认 85%）**立即**删，不管几点；
- 到 90% 直接**拒写**。

因为文件是 1GB 定长分段，删除粒度就是 1GB——**你无法只删某个 topic 的旧消息**。于是两个陷阱：其一是「某 topic 只想留 3 天，但整个 broker 按 72 小时删文件」，保留期是集群级而非 topic 级（RocketMQ 至今没有 per-topic 保留策略）；其二是磁盘被打满时会提前删掉还没消费完的消息，堆积越严重的集群越容易在容量告警时**丢消息**。另外 ConsumeQueue 每个队列至少创建一个 5.72MB 空文件，几千个 topic × 8 queue 的元数据文件本身就能吃掉可观的磁盘与 inode——这是混写方案的第二笔隐性账（读放大之外还有目录膨胀）。

**运维纪律**：CommitLog 的磁盘水位必须按「峰值堆积 × 保留期」预算，并且留出至少 30% 余量。这条我写进过无数容量评审文档，因为每次出事都是 85% 那个开关先跳出来把老消息删了。

## 八、架构师视角的五条启示

1. **成本不会消失，只会搬家。**CommitLog 用「读随机化 + 索引层 + 清理粒度粗糙」换来「写永远顺序、topic 数量免疫」。评审这类方案时别问「好不好」，问「这份成本现在寄存在哪条路径上，那条路径有没有监控和水位」。
2. **全局锁只保护序号分配。**`asyncPutMessage` 把 fsync 和复制移出 `putMessageLock`，是这条纪律的教科书实现。凡是全局限流的写入路径，先看锁的边界里有没有慢操作。
3. **定长记录是免费的复杂度消除器。**ConsumeQueue 用 20 字节定长，把「消费进度管理」这个难题变成一次除法。设计索引/日志结构时，先问自己能不能定长。
4. **异步派发要用 lag 指标对冲。**任何「写路径 + 异步构建派生视图」的结构（CQRS 读模型、ES 同步、数仓 ODS）都必须暴露一个 `DispatchBehindBytes` 式的指标并告警，否则「数据已存在但看不见」会消耗你全部排查预算。
5. **分段文件 = 粗粒度生命周期。**用定长分段换取实现简单，就必然接受保留期无法按业务维度细分。要么在容量上留足余量，要么在架构上把不同保留要求的 topic 拆到不同集群。

## 九、下一篇

这一篇把存储骨架立起来了：一条 CommitLog、一张定长索引、一个异步派发线程。但有两笔账还没算——**发送成功的那一刻，消息到底落到哪一层持久化边界上了？主库挂了它还在不在？**

下一篇《刷盘与复制——同步双写、异步复制与那条 RPO 的红线》拆开 `FlushDiskType`（SYNC_FLUSH 的 `GroupCommitService` 组批、ASYNC_FLUSH 的 `FlushRealTimeService` 定时 fsync）、`SlaveSynchronize` 与 Dledger 之前的主从语义，并把第 4 篇 redo 与第 7 篇复制里那套「RPO 合同」的语言在这里重新用一遍。你会发现 RocketMQ 的 `flushDiskType=ASYNC_FLUSH + brokerRole=SLAVE_ACTING` 这个默认组合，和 MySQL 默认配置一样，是一份没有几个人真正读过的合同。
