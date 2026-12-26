---
weight: 5
title: "RocketMQ 源码解析（五）：定时与延迟——SCHEDULE_TOPIC 的磁盘时间轮与重试退避契约"
date: 2026-12-26 21:55:00
description: "RocketMQ 源码系列第五篇：从「延迟和重试是两门独立生意」讲起，拆 18 个延迟等级为什么是磁盘布局而不是常量、ScheduleMessageService 每级一个位点的扫描模型、出队重投的第二次写与 storeTime 漂移、4.x 不用内存时间轮的恢复成本账、%RETRY% 队列的 delayLevel 递推公式、maxReconsumeTimes 耗尽后 DLQ 的运维面设计、顺序消费挂起整个队列的特例，以及 3.6+ TimerWheel 任意精度定时的代价。"
categories: [RocketMQ]
tags: [RocketMQ, 源码解析, 延迟消息, 定时消息, 时间轮, 重试队列, 死信队列]
---

## 一、先分清合同：延迟和重试是两门独立生意

很多团队把"延迟消息"和"消费重试"当成同一个机制的两种用法——都是"现在不投，晚点投"。源码层面这是两个完全独立的系统，只是最后在同一个地方汇合：

- **延迟消息**：生产者主动声明"这条消息 N 分钟后才可见"，实现主体是 Broker 侧的 `ScheduleMessageService`；
- **消费重试**：消费者消费失败后 `sendMessageBack`，Broker 把它重新包装成一条延迟消息投回 `%RETRY%` 队列，延迟时长由**重试次数**决定。

也就是说，**重试是延迟消息的内部客户**。这个分层很干净：一套磁盘扫描机制服务两门生意，重试只需要回答"第几次失败该等多久"这一个查表问题。看源码时只要盯住 `delayLevel` 这个字段，两条业务线随时可以互相印证。

先立本篇的坐标：第 1 篇说过消费只认 ConsumeQueue，第 2 篇说过写入走 CommitLog 一条大河，第 3 篇说过位点是"条号"。那么"未来的消息"存在哪？RocketMQ 的答案出人意料的朴素——**存在现在里，用目录结构表示时间**。

## 二、18 个等级不是拍脑袋，是磁盘布局

打开配置只会看到一行 `messageDelayLevel = 1s 5s 10s 30s 1m 2m ... 2h`（18 档），很多人以为是客户端 sleep 或者内存定时器。错了：

发送延迟消息时，Broker 把消息 topic 改写为系统 topic `SCHEDULE_TOPIC_XXXX`，原始 topic 塞进属性 `REAL_TOPIC`——和第 4 篇半消息一模一样的"换身术"。关键是队列号的选取：

```java
// ScheduleMessageService（简化）
public static final String SCHEDULE_TOPIC = "SCHEDULE_TOPIC_XXXX";
// 发送侧：延迟等级直接编码为队列号
msgInner.setDelayTimeLevel(delayLevel); // 1~18
// TopicQueueMapping: queueId = delayLevel - 1
// SCHEDULE_TOPIC_XXXX 建 topic 时队列数 = maxDelayLevelAbsent = 18
```

**一个延迟档位 = 一个队列**。这个映射是整套机制的命门：同一档位内的消息，写入顺序天然就是到期顺序（先写先进、必然先到期），所以扫描一个队列只需要顺序读——**把"按时间排序"这个难题，转成了"按写入顺序消费"这个平凡问题**。代价是只支持 18 个离散档位：想定时"周三下午三点整"？4.x 做不到，这是实现方式画出的能力边界（第 4 篇的老教训：边界写在实现里）。

架构复盘会上我常问：为什么不做任意精度？做不出来吗？做得出——把消息写进一个按到期时间排序的磁盘结构即可。但那意味着**写路径从 append-only 退化成随机插入**，第 1 篇 CommitLog 用全部设计换来的顺序写，不能为一个功能特性破例。18 个等级是"调度语义"向"存储形态"妥协后双方都能接受的价格。

## 三、ScheduleMessageService：每档一个游标的扫描模型

延迟的"执行引擎"是每个档位一个 `DelayOffsetTable` 条目 + 一个扫描线程：

```java
// ScheduleMessageService.DelayOffsetTable: level -> offset，重启从磁盘恢复
// 每个 level 一个 ScanThread，核心循环（简化）
SelectMappedBufferResult result = cq.getCqAndMsg(
        SCHEDULE_TOPIC, queueId, offset, CQ_SIZE); // 20 字节定长，第 1 篇的老朋友
if (result == null) { waitForMoment(); continue; }
DispatchRequest dispatch = parse(result);
long delayTime = getTimeMS(delayLevel);
long currTime = System.currentTimeMillis();
if (currTime - dispatch.getMsgStoreTimestamp() >= delayTime) {
    offset = dequeueMsg(queue, dispatch, offset);   // 到期：捞出来投回去
} else {
    if (msgStoreOffset < result.getStartOffset())    // 位点被清理，快进
        offset = result.getStartOffset();
    else waitForMoment();                            // 队首没到期：等，不看后面
}
```

三个细节值得抄进任何"到期扫描"类系统的设计笔记：

1. **队首判定即停（head-of-line by design）**。每轮只看队首消息，没到期就 `waitForMoment()` 睡 100ms 重来，绝不往后扫。敢这么懒，全靠第二节"队列内天然有序"铺的路。如果你的延迟系统里出现了"扫描全表找到期行"，说明存储层没帮你把时间编进布局。
2. **游标是第 3 篇那个"条号 offset"**。`DelayOffsetTable` 持久化到 `delayOffset.json`，重启后续扫——本篇第三次出现"时间/顺序问题最终化简为一个整数位点"。这个系列读到这里你应该习惯了：**RocketMQ 的每个高级特性，底层都是 offset + 顺序读。**
3. **到期精度 = 扫描周期**。消息可能在到期后 0~100ms 才被捞出，档位切换时还有队列锁竞争。评审"延迟消息 SLA"时口径要写成"目标时刻后一个扫描周期内"，而不是"精确到毫秒"。金融场景拿 MQ 延迟做超时关单的，多数事故复盘里都有人以为这个 delay 是精确的。

## 四、出队是第二次写，时间坐标系又漂移了

`dequeueInner` 的动作：从 CommitLog 按 offset 回读整条消息，还原 `REAL_TOPIC`，**重新走一遍 putMessage 投回主线程池**——消息在磁盘上就此有了第二份（延迟份 + 到期份），和第 4 篇半消息的 commit 重投完全同构：

```java
// MessageUtil / ScheduleMessageService.dequeueInner（简化）
messageInner.setTopic(REAL_TOPIC);       // 还原业务 topic
messageInner.setQueueId(REAL_QID);
PutMessageResult putResult = this.brokerController.getMessagingProcessor()
        .putMessage(messageInner);        // 第二次 append 进 CommitLog
```

于是第 4 篇那句警告原样生效：**msgId、storeTime、落点队列全部重生成**。延迟消息到期后 storeTime 是"到期时刻"而非"发送时刻"——这直接改变了 `delayOffset.json` 之外另一个系统的时间语义：第 3 篇讲 `resetOffsetByTime` 二分用的是 storeTime，如果你的业务靠"按发送时间重置位点"，延迟消息的第二次写会让它在时间轴上凭空后移。我见过一个对账系统按发送时间重放，延迟了 2 小时的风控消息被重置逻辑整个跳过——**同一个"时间"词，在 producer 时间、storeTime、到期时间三个坐标系里是三件事。**

## 五、4.x 的账本：为什么宁可 18 档也不上时间轮

时间轮是这个领域的标准答案（Kafka 的 Purgatory、Netty 的 `HashedWheelTimer` 都在用），4.x 偏偏不用。这不是没想到，是**恢复成本**这笔账：内存时间轮里的"哪些消息将在何时到期"是纯易失状态，Broker 重启就要全量重建——扫描所有未到期消息重挂轮子，恢复时长和延迟堆积成正比，主备切换时这是一场灾难。

4.x 的方案里，调度状态**就是数据布局本身**：重启后从 `delayOffset.json` 续扫 SCHEDULE 队列，"未来"不需要重建，因为它从未以独立状态存在过。这是一个非常老的架构原则的又一次出场：**能不维护状态，就不维护状态；要维护，就让状态可以从数据免费推导**（第 4 篇的 half/op 差集、第 2 篇从 CommitLog 尾部重建，同一个思想）。

任意精度定时最终在 3.6+ 以 `TimerWheel` 形态落地——但注意它不是内存轮：消息先写入专门的 `TimerLog`（append-only），`TimerWheel` 文件是按到期 tick 分桶的**磁盘链表**（每桶存该桶消息在 TimerLog 的 offset 链）；到期由 enqueue/dequeue 双线程把消息搬回业务 topic——**又一次第二次写**。重启恢复 = 顺序扫 TimerLog 重建桶链表，状态依然可从数据推导。等于把 4.x 的"队列 = 档位"推广成了"桶 = 时刻"，用两份 append-only 文件模拟时间轮。精度的价格：任意定时不再免费，它多了一次全量扫描恢复的时间，且 Timer 消息在到期前同样受文件保留期约束——**定时时长超过 `fileReservedTime`（默认 72h）的调度消息会随过期文件一起被删**，这是 4.x 18 档时代就埋着的坑（档位 ≤ 2h 所以没人踩），换成任意精度后必须有告警。

## 六、%RETRY%：重试退避是一条查表递推

消费失败的链路（并发模式）：`ConsumeMessageConcurrentlyService` 收到业务返回 `RECONSUME_LATER` 或抛异常，调 `sendMessageBack` 回传 Broker；Broker 端把消息转投该消费者组的 `%RETRY%topic_group` 队列，**延迟档位按重试次数递推**：

```java
// sendMessageBack 侧（简化）：delayLevel = reconsumeTimes + 3
// 0 次失败 -> level 3 = 10s，1 次 -> 4 = 30s，2 次 -> 5 = 1m ... 
// 到顶 level 18 = 2h 后保持 2h 恒定重投
```

`reconsumeTimes + 3` 这个看起来丑陋的魔数，展开就是上面那张表：**起步 10 秒、指数退避、封顶 2 小时**。为什么起步不是 level 1（1s）？因为瞬时故障（下游抖动、发布重启）在 10 秒窗口内自愈的概率最高，1s/5s 两次重试大概率是火上浇油——重试策略的本质是给依赖方恢复时间，不是给自己的失败加快速率。为什么封顶 2h？重试是占用 SCHEDULE 队列与重试队列容量的无界承诺，封顶是把"永久失败的中毒消息"推向 DLQ 的强制出口。

重试次数到 `maxReconsumeTimes`（默认 16）后不再递推，**投进 `%DLQ%topic_group` 死信队列，系统承认自动化到此为止**。第 3 篇说过 offset 只认最后一次——重试消息在 `%RETRY%` 队列里是普通消息、占普通位点，所以**重试队列堆积时消费者照常按条号顺序消费，"第 16 次的消息"和"第 1 次的消息"混在一个坐标系里**，排查时只能看消息属性 `RECONSUME_TIMES`。写消费端日志不带这个字段，等于自断臂膀。

## 七、顺序消费的特例：用整个队列的停顿换一个序

顺序消息失败的处理走了完全另一条路（`ConsumeMessageOrderlyService`）：不发消息回 Broker、不进 `%RETRY%`，而是**本地循环重试 + `SUSPEND_CURRENT_QUEUE_A_MOMENT` 挂起当前队列**。失败期间这个队列的位点原地不动，消费者线程反复投递同一条消息；超过 `maxReconsumeTimes`（顺序模式默认也是 16，但本地计数）才发回 DLQ。

两种模式的分岔把顺序的代价演示得淋漓尽致：**并发重试把失败消息挪出主路（乱序换吞吐），顺序重试把整条主路为失败消息让停（吞吐换有序）**。业务评审时"我们要顺序"这句话，必须追问到这一层：一条中毒消息可以容忍阻塞这个分区多久？答案超过分钟级，就不该用 MQ 顺序，该用"分区键 + 消费端版本向量"自己做有序收敛。另外注意 Broker 端 `suspend` 时长直接决定重试频率，默认 1 秒——顺序消费的重试风暴（比如消息体本身非法）会以每秒一次的速率打在同一队列上，`broker.log` 里 `pull message not epoch` 刷屏就是它的指纹。

## 八、DLQ 是被设计出来的运维面

源码对 DLQ 的处理只有一句话级别：投进去，然后**什么都不做**——不投递、不过期提醒、无自动重放。这不是缺失，是合同：死信 = "自动化已失败，等人来"。但"等人来"要工程化，我要求各团队把 DLQ 当产品接口对待：

1. **告警绑定在 `%DLQ%` 队列的位点差上**，而不是绑消费异常日志——消息可能从重试路径静默滑进 DLQ，日志里未必有错。
2. **重放工具链**：DLQ 里的消息带 `ORIGIN_MESSAGE_ID` 与原业务属性，重放 = 原样发回业务 topic（幂等键用业务键，第 4 篇的教训在此第三次生效）。RocketMQ 4.x 的运维控制台没有一键重放，要么写 `DefaultMQProducer` 脚本搬运，要么用 `resetOffsetByTime` 对 DLQ 组位点——**把这两条路在事故演练里走通，而不是在事故当天**。
3. **DLQ 保留期**是独立文件，同样吃 `fileReservedTime`。中毒消息如果三周没人处理，它会在 DLQ 里也过期——"等人来"的合同里要写明人来的期限。

## 九、架构师的五条带走

1. **调度状态优先落在数据布局里**。"队列 = 档位""桶 = 时刻"的磁盘时间轮，换来的是重启零重建；如果你的定时器系统需要"启动时恢复任务表"，先问任务表能否从事件日志推导。
2. **退避是给对方留恢复时间，不是给自己加速**。reconsumeTimes+3 起步 10s、指数、封顶 2h——设计自家重试时照这个形状画，再按依赖 SLA 调常数；同时给"第 N 次重试"打进日志，它是排障坐标系。
3. **每一次延迟/事务/重试，磁盘上都是第二次写**。容量规划按"逻辑消息 × 机制放大系数"算 CommitLog 吞吐，别按业务条数算；msgId 与 storeTime 在重投后漂移，幂等键和按时间重放都必须以业务键、业务时间为锚。
4. **定时能力的上限藏在存储参数里**。18 档是布局的妥协，任意定时受文件保留期封顶——写 SLA 前先看 `messageDelayLevel` 和 `fileReservedTime` 这两个参数，能力边界是从参数表里长出来的。
5. **DLQ 要有主人**。位点差告警、重放脚本、处理时限，三件套缺一个，死信队列就只是延迟更长的黑洞。

## 十、下一篇

存储、持久化、进度、事务、时间——单 Broker 的世界讲完了。第 6 篇（收官）《高可用——NameServer 的弱一致路由与 Dledger 的多数派》，回答两个问题：为什么 RocketMQ 敢用最终一致的 NameServer 做路由中枢（对比第 7 篇 MySQL 的自动 failover 三角债，路由误判和选主误判是完全不同的风险敞口）；以及 Dledger 用 Raft 把主从切换从"运维剧本"变成"协议事件"时，第 2 篇那条 RPO 红线怎么从"配置档位"升级成"多数派承诺"——以及为什么多数生产集群仍然停在主从 + 手动切换，没有启用 Dledger。
