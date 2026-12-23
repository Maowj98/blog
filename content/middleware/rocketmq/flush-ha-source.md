---
weight: 2
title: "RocketMQ 源码解析（二）：刷盘与复制——同步双写、异步复制与那条 RPO 的红线"
date: 2026-12-23 21:55:00
description: "RocketMQ 源码系列第二篇：从 asyncPutMessage 出锁后的 handleDiskFlush / handleHA 两条尾巴讲起，拆 FlushRealTimeService 与 GroupCommitService 的组批差异、SYNC_FLUSH 的落盘幻觉、PutMessageStatus 的降级语义、HAService 的 slaveAckOffset 状态机与主从拉式复制、brokerRole 三档组合出的「同步双写」到底承诺了什么、Dledger(Raft) 的第二套世界观，最后给出一张可以直接拿去评审的 RPO 合同表。"
categories: [RocketMQ]
tags: [RocketMQ, 源码解析, 刷盘, 主从复制, Dledger, RPO, 高可用]
---

## 一、先问一个问题：`SEND_OK` 那一瞬间，消息到底在哪

第 1 篇把写路径讲到 `asyncPutMessage` 出锁为止——全局锁只保护「算 offset + 写进 mmap」，落盘和复制都在锁外。出锁之后紧接着两行代码，就是这一篇的全部内容：

```java
// CommitLog.asyncPutMessage 尾部
handleDiskFlush(msg, putMessageResult, complete);  // 尾巴一：刷盘
handleHA(msg, putMessageResult, complete);         // 尾巴二：复制到从库
```

这两行决定了三件事：**掉电丢不丢消息（durability）、主库挂了丢不丢消息（RPO）、以及写入 P99 长什么样**。而绝大多数团队对它们的认知，停留在「把 flushDiskType 设成 SYNC_FLUSH 比较安全」这一句话上。

我这些年做架构评审，凡是涉及消息队列的容量与容灾方案，一定会追问一句话：**「链路上有没有第二副本？如果有，写请求是在等它的 ACK 吗？」**这句话能同时把刷盘和复制两个维度问出来。这一篇就把 RocketMQ 对这句话的回答，逐段拆开看。

先立坐标系。消息从 producer 到「真正安全」，要穿过三层边界：

```
第 1 层  mmap 映射内存（page cache）  ← appendMessage 完成，锁已释放
第 2 层  主库磁盘                     ← FlushRealTimeService / GroupCommitService
第 3 层  从库（自己的 mmap → 磁盘）    ← HAService 复制 + 从库刷盘
```

`PutMessageResult` 里那个 `PutMessageStatus` 就是这三层边界的进度条：`SEND_OK` / `FLUSH_DISK_TIMEOUT` / `FLUSH_SLAVE_TIMEOUT` / `SLAVE_NOT_AVAILABLE`。记住这张表比记住类名重要得多，本篇第七节给出完整版。

## 二、刷盘的两条线程：定时 fsync 与组批等待

`handleDiskFlush` 的第一层分支就是配置：

```java
// DefaultMessageStore.handleDiskFlush
if (messageStoreConfig.getFlushDiskType() == FlushDiskType.SYNC_FLUSH) {
    // 提交一个请求给 GroupCommitService，然后 future.wait 阻塞等待
    GroupCommitRequest req = new GroupCommitRequest(result.getNextOffset()); // 带“必须刷到哪个 offset”
    GroupCommitService.GroupCommitRequest future = this.groupCommitService.putRequest(req);
    future.waitForFlush(messageStoreConfig.getFlushTimeoutMillis()); // 默认 1s
    if (flushStatus != FLUSH_OK) putMessageResult.setPutMessageStatus(PutMessageStatus.FLUSH_DISK_TIMEOUT);
} else {
    // ASYNC_FLUSH：什么都不做，交给后台线程，请求立即返回
    this.flushRealTimeService.start();
}
```

两种模式的实现差距比配置名暗示的大。

**ASYNC_FLUSH（默认）** 由 `FlushRealTimeService` 周期性刷盘：

```java
// FlushRealTimeService.run1()
while (!this.isStopped()) {
    boolean flushOK = this.commitLog.flush();   // 遍历 MappedFileQueue, 逐个 force(fsync)
    if (!flushOK && currentTimeMillis() - lastFlushTimestamp >= flushDiskTimeout) { ... }
    // 默认 flushIntervalCommitLog = 500ms；另有一层 CommitRealTimeService 先做 mmap.commit
    Thread.sleep(flushIntervalCommitLog);
}
```

注意它有两个坑，都藏在这段朴素代码里。第一，**`flush()` 是全量扫描**——`MappedFile.flush()` 内部对每个文件调 `mmap.force()`，如果 page cache 里有大量脏页、或者磁盘正在被别的进程折腾（比如凌晨的清理任务在删文件），一次 fsync 的耗时会远远超过 500ms 的节拍，脏页越积越多，形成正反馈。第二，`FlushRealTimeService` 刷盘失败会打错误日志并**继续下一轮**，没有任何机制把这个失败回传给已经拿到 `SEND_OK` 的客户端。也就是说：**异步刷盘模式下，客户端拿到的 `SEND_OK` 只代表消息进了内核页缓存**，进程 crash 大概率还在（page cache 属于 OS，JVM 挂了不丢），但机器掉电就没了，窗口期约等于 `flushIntervalCommitLog`。

**SYNC_FLUSH** 走 `GroupCommitService`，这是 RocketMQ 写路径上最漂亮的一段设计：

```java
// GroupCommitService.run()：双 List 交换
while (!this.isStopped()) {
    this.waitForRunning(10);        // 请求到来会立刻 wakeup
    List<GroupCommitRequest> requestsWrite = this.requests;
    List<GroupCommitRequest> requestsRead = this.tmpRequests;
    this.requests = requestsRead;   // ← 交换，不加锁收集，不加锁处理
    this.tmpRequests = requestsWrite;
    for (final GroupCommitRequest request : requestsWrite) {
        // 一次 flush 满足一批等待者：所有请求要的都是“当前已写入的最大 offset”
        this.commitLog.flush(request.getMaxOffsetWhenPutMessage());
        request.wakeupFlushThread(rsp);
    }
}
```

**这就是 MySQL 第 4 篇 `log_writer`/`log_flusher` 组批的又一次递归。**单个 fsync 的固定成本（毫秒级机械寻道、SSD 的提交队列延迟）被均摊给同一批等待的所有生产者，吞吐可以做到很高。双 List 交换（swap）而非加锁遍历，是「收集与处理分离」的经典手法，Kafka 的 `ReplicaFetcherThread` 攒批、etcd raft loop 的 ready 结构，全是同一个骨架。

但组批的代价必须一起讲清楚：**等待者是被组批拖住的**。`future.waitForFlush(1000)` 意味着这个 Netty 工作线程在阻塞。一旦 fsync 尾延迟抖到 500ms 以上，broker 的 processor 线程池会被这批阻塞请求占满，进而触发 `SEND_MESSAGE` 线程池排队、全 broker 写超时雪崩。**同步刷盘不是「更安全的开关」，它是一种把磁盘抖动直接传导给线程池的资源策略。**我在生产上见过最惨的一次事故，就是把一个 SSD 已经写满 90% 的集群从 ASYNC_FLUSH 改成 SYNC_FLUSH，第二天 processor 线程池全满告警。

还有一个细节，如果开了 `transientStorePool`（第 1 篇提到的堆外写池），`GroupCommitService` 刷盘前要先做 commit：请求里带 `needFlush` 与 `needSync` 两个标志，先由 `CommitRealTimeService` 把 DirectByteBuffer 拷贝进 mmap，再 fsync。**多一次内存拷贝，换来「写路径不受内核回写节拍干扰」的确定性。**这个组合（堆外池 + SYNC_FLUSH）才是 RocketMQ 在金融场景里真正的配置形态，而不是单开 SYNC_FLUSH。

## 三、复制：一条从库主动拉取的流水线

`handleHA` 的入口只在主库是 `SYNC_MASTER` 或 `SLAVE_ASYNC` 之类角色时才有实际意义：

```java
// DefaultMessageStore.handleHA
if (messageStoreConfig.isEnableHA() && !brokerConfig.isSlaveActingMaster()) {
    final HARequest req = new HARequest(msg.getCommitLogOffset(), msg.getMsgSize(), groupCommitRequest);
    this.haService.putRequest(req);   // 同样是双 List 交换的组批线程（GroupTransferService 的后继）
}
```

结构上 `HAService` 和 `GroupCommitService` 是姐妹：一个单线程 `GroupTransferService` 消费请求列表，唤醒那些需要等待从库 ACK 的连接。**而复制本身是拉式的**——从库连上主库后，主库为它起一个 `DefaultHAConnection`，其中 `HASender` 线程按从库上报的 offset 从 ConsumeQueue 派发后的位点去 CommitLog 取数据推过去：

```java
// DefaultHAConnection.HASender.run() 主干
while (!isStopped()) {
    long next = this.clientReportMasterPhyOffset;   // 从库定期上报自己读到哪了
    SelectMappedBufferResult result = CommitLog.this.mapperQueue.select(next, windowSize);
    this.socketChannel.write(...);                   // 发送 commitlog 数据 + masterPhyOffset
    // 收到从库 ack 后推进
    this.slaveAckOffset = ackOffset;
}
```

从库侧收到数据写自己的 CommitLog，然后回一个 ACK（新版本的 `ConfirmLogData` 里带 `confirmPhyOffset` 与 `flushPhyOffset`，**明确区分「我收到了」和「我落盘了」**——这个区分本身就是 RPO 语义的体现）。

连接有个状态机，很多人排障时从没看过它：

```java
public enum HAConnectionState { TRANSIENT, RUNNING, SUSPEND }
// TRANSIENT: 刚建连，还没确定从库的位点
// RUNNING  : 正常追增量
// SUSPEND  : 从库位点落后过多/异常，暂停，等从库自己校正
```

`SUSPEND` 是个值得盯的状态。主库 CommitLog 只保留 72 小时（第 1 篇的分段删除），从库断网太久、位点指向的文件已经被删掉，复制就永远接不上了——只能清空从库数据重新全量同步。**这是 MySQL 第 7 篇里「relay log 位点被 purge」的同一道题**：任何基于位点的增量复制，都必须回答「位点还能不能找回」，而答案永远是「保留窗口要大于最大可能的中断时长」。

## 四、`brokerRole` 三档与那个没人细想的降级

角色配置和数据安全的关系，比刷盘更直接：

| brokerRole | 写请求是否等从库 | 主库宕机丢什么 |
|---|---|---|
| `ASYNC_MASTER`（默认） | 不等，`GroupTransferService` 只负责推 | 主库本地未落盘 + 未复制的部分，全丢 |
| `SYNC_MASTER` | 等 `slaveAckOffset` 追上本次 offset（有超时） | 主库磁盘之外的数据（因为从库已 ACK） |
| `SLAVE` | 不接收写 | — |

所谓「同步双写」在 RocketMQ 的语境里是 `SYNC_FLUSH + SYNC_MASTER` 的组合，官方文档推荐生产用这个组合。但请注意 `handleHA` 等 ACK 是带超时的：

```java
if (!response) {
    putMessageResult.setPutMessageStatus(PutMessageStatus.FLUSH_SLAVE_TIMEOUT);
}
```

关键在这里——**超时之后消息已经写进主库 CommitLog 了，主库不会回滚**。也就是说 `FLUSH_SLAVE_TIMEOUT` 的语义不是「写入失败」，而是「写入成功但 RPO 承诺未兑现」。于是真正的问题抛给了客户端：

- 如果 producer 把它当成功忽略，那 `SYNC_MASTER` 在磁盘抖动的时刻就悄悄退化成了 `ASYNC_MASTER`——你的 SLA 是弹性的。
- 如果 producer 当失败重试，消息会**重复**（RocketMQ 只保证 at least once），下游必须幂等。
- 还有一个更早的失败态 `SLAVE_NOT_AVAILABLE`：主从断连期间，`SYNC_MASTER` 会直接拒绝写入。**这是设计上的正确选择——宁可写失败，不要悄悄降级**——但代价是从库挂掉时集群写不可用，很多团队就是因为接受不了这个，回去配了 `ASYNC_MASTER`。

我评审时把这一段列为必问项：**「你的 producer 对 `PutMessageStatus` 的四个非 OK 值分别做了什么？」** 大多数答案是「只看 exception，不看 status」。那么恭喜你，你花两倍机器成本买的 `SYNC_MASTER`，在第一次从库抖动时就已经静默作废了。合同没被读，就等于没签。

另外提一个反直觉的取舍：`SYNC_MASTER` 的等待是**每个写请求等一个网络 RTT 加从库落盘**，跨机房部署主从时这个 RTT 会变成毫秒级常数加在每一次发送上。要么同机房（容灾域不独立），要么跨机房（延迟换安全）——**没有免费的第三副本**，这句话我在 Kafka 和 MySQL 系列里都写过，在 RocketMQ 这里同样成立。

## 五、Dledger：把「拉式复制」换成「Raft 法定人数」的另一套世界观

原生主从是**异步的、单向的、从库只有一份的**：谁 ACK 到哪、从库能不能顶上、主库挂了谁来选，全都不在 broker 内部解决——所以 4.x 之前高可用要么靠人工，要么靠外部脚本。Dledger 是另一套世界观：

```
CommitLog 的存储被包进 DLedgerCommitLog，底层用 Raft 日志复制
leader 写 → appendEntries 给 follower → 多数派 ACK → commit
```

它一次性解决三件事：**多数派确认（RPO 可证明）、自动选主（failover）、角色可解释（term/index）**。代价也很实在：至少 3 个节点、每次写要等多数派、运维心智从「主从」变成「Raft group」，而且 DLedger 模式下部分特性受限（历史上事务消息、延迟等级、主 slave 读分流的支持都不完整）。

所以生产现实是：**多数集群仍是 `ASYNC_MASTER/SYNC_MASTER` + 主从，Dledger 用得少**。这不是它不好，而是它的成本模型（3 副本 + 每写等法定人数 + 迁移成本）打不过「接受小概率丢消息 + 下游幂等 + 业务补偿」。这是一道典型的架构题：**在 at-least-once 语义和幂等消费已经能兜住业务一致性的场景里，把 RPO 从「秒级」压到「零」的边际收益有多大？**我的答案是：对账类、账务类的 topic 值得单独拆一个 DLedger 集群，而不是全集群改造。**用一致性等级切分数据流，比用一致性等级统一集群便宜得多。**

## 六、从库不只是备份：offset 同步与读分流

最后补一个常被忽略的事实——从库在主库视角里承担的不只是数据安全。

```java
// SlaveSynchronize：主库定时（默认 10s）从从库拉这些元数据
ConsumeOffsetTable / DelayOffsetTable / SubscriptionGroupTable / TopicQueueTable / TimerMetrics
```

消费者的 offset 持久化在**从库**上（`flushConsumeTimer` 与 broker 的 `brokerConfig` 主从配置），主库重启不丢消费进度。这是很聪明的一手：**把高频小写（offset 提交）从主库的写路径上摘出去**，避免它去和消息写入抢同一块盘——和第 1 篇「锁外落盘」是同一个纪律的延伸。

还有 `slaveReadEnable`：当消息在页缓存里已经被换出（消费者堆积严重，索引指向的 CommitLog 落到磁盘），主库会引导消费者去从库读，**把磁盘随机读从主库摘走**。这是混写方案的读代价在运维层的补丁：主从不是冷备，它是读流量的泄压阀。前提是消费者 SDK 能正确处理 `PULL_OFFSET_MOVED` / broker 地址重定向。

## 七、把这一切写成一张可以贴进评审文档的 RPO 合同

| 配置组合 | 掉电丢失窗口 | 主库宕机丢失 | 写延迟 | 从库故障时 |
|---|---|---|---|---|
| `ASYNC_FLUSH` + `ASYNC_MASTER`（**默认**） | ~500ms 页缓存 | 未复制部分（无上限） | 最低 | 无感 |
| `SYNC_FLUSH` + `ASYNC_MASTER` | 0 | 未复制部分 | 中（fsync 尾延迟传导线程池） | 无感 |
| `ASYNC_FLUSH` + `SYNC_MASTER` | 主库~500ms | 0（从库已 ACK） | 中（网络 RTT） | 拒写 / 需重试 |
| `SYNC_FLUSH` + `SYNC_MASTER`（**推荐**） | 0 | 0（若 ACK 含 flush） | 最高 | 拒写 / 需重试 |
| Dledger 多数派 | 0 | 0 | 最高（等法定人数） | 少数派挂仍可用 |

读这张表的正确方式，是把它当成一份**需要客户端配合履行的合同**，而不是一组独立开关。合同三要素：**存储端承诺什么（表里的行）→ 客户端如何解读失败状态（`PutMessageStatus`）→ 下游是否幂等**。三者缺一，前面的配置就是纸面安全。

## 八、架构师视角的五条启示

1. **「同步」是组批出来的，不是单次做出来的。**`GroupCommitService`、`HAService` 的 GroupTransfer、MySQL 的 `ordered_commit`、Kafka 的 `ReplicaManager`——所有声称「同步落盘/同步复制」的系统，底层都是攒批 + 一次 IO 满足多个等待者。看到同步语义，先找它的组批点，那里就是延迟抖动的源头。
2. **组批必然伴随阻塞式等待，所以要给等待配预算。**`waitForFlush(flushTimeoutMillis)` 是资源保护，但真正的风险在 processor 线程池被这批等待占满。评估 SYNC_FLUSH 时不要只看 TPS，要看**磁盘尾延迟与线程池大小的乘积**。
3. **失败状态要回传，且回传了就得有人读。**`FLUSH_DISK_TIMEOUT` / `FLUSH_SLAVE_TIMEOUT` / `SLAVE_NOT_AVAILABLE` 三个值的存在，说明 RocketMQ 选择了「不静默降级」。但客户端如果不看 status，服务端的所有诚实都会被浪费。**做一次生产代码走查：所有 send 调用是否处理了非 OK 的 PutMessageStatus。**
4. **RPO 的度量单位不是配置，是时间。**`SYNC_MASTER` 的 RPO 是「主库已 ACK 未落盘的从库窗口」，`ASYNC_MASTER` 的 RPO 是「复制延迟 + 从库刷盘间隔」。把它写成秒数填进容灾预案，才是可验收的承诺——这正是 MySQL 第 7 篇 `Seconds_Behind_Master` 那套口径的 RocketMQ 版（对照指标：`TransferedBytes`/`BehindBytes` 类 HA 积压）。
5. **用一致性等级切分数据流，别用一致性等级统一集群。**账务类 topic 单独上 SYNC 双写甚至 Dledger，日志埋点类 topic 留在 ASYNC——比全集群一刀切的成本低一个数量级。第 1 篇说过「保留期无法按 topic 细分」是混写的粗粒度代价，这一篇的结论正好相反：**一致性等级是可以按 topic 切分的，一定要用上这个自由度。**

## 九、下一篇

到这里，一条消息「写进去并且活得下来」的路径讲完了：mmap → 组批刷盘 → 拉式复制到从库 → 从库 ACK。但第 1 篇埋下的那句「消费进度就是一个数字」还没真正展开——

**这个存在从库上的数字，重置时会发生什么？**`resetOffsetByTime` 如何在 ConsumeQueue 里二分找到那个时间戳对应的位点？从 0 开始重放和从末尾跳过，哪一种才是事故现场的正确操作？消费者组的 offset 提交为什么可能倒退回被丢弃的消息？

下一篇《消费进度——offset 提交、二分重置与一次事故现场的重放》，我们沿着 `ConsumeQueueStore` 的定长寻址往下走，把消费端的账算清楚。
