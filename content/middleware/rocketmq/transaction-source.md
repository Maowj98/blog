---
weight: 4
title: "RocketMQ 源码解析（四）：事务消息——半消息、回查与两阶段裁决树的消息队列分身"
date: 2026-12-25 21:55:00
description: "RocketMQ 源码系列第四篇：从「事务消息到底卖什么合同」讲起，拆半消息的 topic 换身术、commit 的重投路径与 rollback 的 op 墓碑、TransactionalMessageCheckService 的 60 秒回查轮询与队列锁、half/op 对账结构与 MySQL 两阶段提交裁决树的镜像关系、回查上限 10 次造成的丢消息事故，以及 5.x 基于 Pop 的原地翻转新范式。"
categories: [RocketMQ]
tags: [RocketMQ, 源码解析, 事务消息, 半消息, 回查, 两阶段提交]
---

## 一、先掰开合同：事务消息卖的不是原子性，是"最终可见"

几乎所有对 RocketMQ 事务消息的介绍都会写"保证本地事务和消息发送的原子性"。这句话在源码层面是不成立的，先把正确的合同念一遍：

**RocketMQ 事务消息保证的是——本地事务一旦提交，消息最终一定可见；本地事务一旦回滚，消息一定不可见。两个方向都有对账机制兜底。但它不保证"提交的瞬间可见"，更不提供任何跨系统的原子快照。**

也就是说这是一个**裁决 + 对账**模型，不是 2PC 的原子提交模型。为什么先把这个掰清楚？因为我见过太多方案评审里，团队拿事务消息当"分布式事务"用，假设下单库和库存消息会"一起成功或一起失败"——实际上中间存在一个由回查周期决定的可见性延迟窗口，下游在这个窗口里看到的永远是"本地事务已成、消息未现"的中间态。合同价目表不清楚，SLA 就是错的。

带着这个认知再看源码，整条链路就是 MySQL 第 5 篇那棵崩溃裁决树的消息队列分身：half 消息是 prepared 记录，op 消息是决议记录，回查是周期对账任务。RocketMQ 把 InnoDB 那套"两份日志 + 崩溃后以日志为准裁决"的思想，原样搬到了 Broker 上。

## 二、半消息去了哪：一次 topic 换身术

生产者侧 `sendMessageInTransaction` 的第一步，是把消息按普通发送流程投出去，只是系统标志位打了 `TRAN_MSG`：

```java
// SendMessageProcessor 入口（简化）
Message resultMsg = this.msgCheck(service, req, response);
if (MessageSysFlag.check(req.getSysFlag(), MessageSysFlag.TRANSACTION_NOT_TYPE) 
        && this.brokerController.getTransactionalMessageService() != null) {
    // 关键动作：不落到业务 topic，做一次"换身"
    msgInner = this.messageUtil.createHalfMessage(msg);
}
```

`createHalfMessage` 做的事情非常朴素：**把消息的 topic 改成系统 topic `RMQ_SYS_TRANS_HALF_TOPIC`，原始 topic 存进消息属性 `REAL_TOPIC`，并把 `WAIT_STORE_MSG_OK` 置为 false**。消费者为什么会"看不见"半消息？不是权限控制、不是过滤标记——它根本就没写进业务 topic 的 ConsumeQueue。第 1 篇讲过，消费只认 ConsumeQueue 的逻辑队列，半消息派发进的是系统队列，业务订阅组永远拉不到。**不可见的实现不是"藏"，是物理上换了房间。**

这个设计选择值得玩味。另一种显而易见的做法是消息照投业务 topic，消费端拉到时检查"事务标记"再过滤——那是 Kafka 事务（control batch marker）的思路，代价是每条消息的读路径都要多一次判断，且未提交消息会占用消费者的位点推进逻辑。RocketMQ 选了另一条路：**写入时分流，代价全部押在 commit 路径上**。往下看就知道这笔账怎么算。

## 三、commit 是一次重投，rollback 是一块墓碑

本地事务执行完，生产者回调返回 `COMMIT_MESSAGE` / `ROLLBACK_MESSAGE`，走 `EndTransactionProcessor`。两个分支在源码里的待遇完全不同：

```java
// commitTransaction（简化）
MessageExt msgInner = this.messageUtil.getHalfMessage(halfOffset); // 按 offset 回读 half
MessageExt recoverMsg = this.messageUtil.restoreOriginalMessage(msgInner);
// recoverMsg 的 topic/queueId 从 REAL_TOPIC 属性还原
this.messageUtil.commit(recoverMsg);      // 本质：重新走一遍 sendMem2Queue
// 同时在 OP topic 追加一条内容只有 half offset 的记录
this.messageUtil.sendOpMessage(...);
```

**commit 的实现是：把半消息从 HALF topic 里捞出来，还原真实 topic，再原样投一遍。** 消息体在 CommitLog 里就此存在了两份——半消息一份、最终消息一份。回滚则简单得多：half 一个字不改，只往 `RMQ_SYS_TRANS_OP_HALF_TOPIC` 追加一条记录这条 half 的 offset 的墓碑。

于是 Broker 的"事务状态"就是一个纯对账结构：**half 队列是全量流水，op 队列是已处置清单，两者做差集就是"待裁决集合"**。恢复时（`recoverTransactionOffset`）扫描一遍重建内存 offset 表。没有任何锁、没有任何状态机字段——用两条 append-only 日志的差集表达可变状态，这是 LSM、事件溯源、乃至 MySQL 第 5 篇 binlog/redo 对账的同一种世界观：**append-only 系统里，"删除"和"修改"都是幻觉，只有追加后的对账是真实的。**

代价也在这里明摆着：commit 重投意味着消息的 storeTime、msgId、队列落点全部会变（`ORIGIN_MESSAGE_ID` 属性保留原始 offset 供追溯）。如果你的对账系统拿 msgId 做幂等键，恭喜——半消息和最终消息是两个 ID。第 3 篇说过幂等窗口是重放的上限，这一篇补一刀：**幂等键要选业务键，不要选中间件生成的键**，事务消息、重试队列（`%RETRY%` 的新 msgId）都会打脸后者。

## 四、回查：一场 60 秒一轮的对账，和它的锁

如果生产者在本地事务执行后、发送 commit 前宕机了怎么办？这正是裁决树要接住的崩溃场景。Broker 侧的兜底是 `TransactionalMessageCheckService`：

```java
// TransactionalMessageCheckService —— 事务消息检查线程，默认 60s 一轮
public void run() {
    while (!this.stopped) {
        long start = System.currentTimeMillis();
        this.check();                       // 对 HALF topic 每个队列执行 defaultCheck
        if (interval > 0) wait(interval - cost);
    }
}

// defaultCheck 核心：从上次检查位点开始顺序扫 half 队列
for (MessageExt msg : halfMsgs) {
    if (op 表已包含该 offset)  → skip（其实已处置，纯对账清理）
    else → checkListener 回查生产者
}
```

回查的寻址目标不是随便找的：半消息属性里存了发送方的 `UNIQ_KEY` 与 client 信息，Broker 通过 `checkRequestHolder` 把 `CheckTransactionStateRequest` **定向发给当初那个生产者实例**——由它执行用户实现的 `checkLocalTransaction()`，回答这条本地事务到底成没成。超过 `checkMaxRepeat`（默认 16 次，代码里由 half 消息属性 `RETRY_TIMES` 累加）仍回答不了，**Broker 直接投墓碑回滚**。

这里有两个工程细节值得抄进自己的对账系统设计：

1. **回查要加队列锁**。集群里多个 Broker 都订阅了半消息回查逻辑？不——HALF topic 的每个队列通过 `lockBatchMQ` 锁到某一个 Broker 实例，`clientLockInTimeWindow` 内免重锁。没有这把锁，同一批 half 消息会被多个节点重复回查，生产者收到莫名其妙的 check 请求还会互相踩 `RETRY_TIMES`。**多副本对账任务必须显式分片或抢锁，否则对账本身就是风暴源。**
2. **回查是轮询而不是定时器**。它不维护"这条 half 该在 T+60s 检查"的精确定时，而是每轮从持久化位点顺序扫。好处是实现极简（又是一个 offset + 顺序读，第 3 篇的坐标系复用）；坏处的种子埋在第六节。

## 五、镜像回看：half/op 就是 prepared/binlog commit

把 MySQL 第 5 篇的裁决树画在左边，RocketMQ 的事务消息画在右边，会发现严丝合缝：

| | InnoDB 两阶段提交 | RocketMQ 事务消息 |
|---|---|---|
| 预写 | redo `prepared` + XID | half 消息落 HALF topic |
| 决议 | binlog `XAID ... COMMIT` | commit 重投最终消息 / op 墓碑 |
| 崩溃裁决 | binlog 有 XID 则提交，redo 有 prepare 无 binlog 完整记录则回滚 | op 集合里有的 half 视为已处置，无决议的进回查 |
| 异步对账 | 复制链路、备份恢复时的 XID 校验 | `TransactionalMessageCheckService` 周期回查 |
| 最终防线 | —（应用层） | 回查重数超限强制回滚 |

为什么两套系统都长成这样？因为问题同构：**参与者有两个（本地事务/消息可见性），故障窗口出现在两次持久化之间**。只要拒绝"跨资源原子原语"（RocketMQ 管不了你的业务库），剩下的唯一解就是"每个动作先落一条可重放的日志，然后靠对账收敛"。分布式系统走到深处，一致性只有两个工具：要么共享一个原子裁决点（Paxos/Raft/ZK），要么各自记账 + 对账。RocketMQ 事务消息选了后者——这决定了它天然只做最终一致，也决定了**裁决延迟的下限就是回查周期**。

## 六、事故现场：一次回查引发的丢消息

前年帮一个支付团队复盘：退款消息用事务消息投递，灰度期间偶发"本地退款已入账、消息永久消失"。源码链路走下来，问题出在两处叠加：

**第一处，`checkLocalTransaction` 的实现拿错了证据。** 用户的回查回调里重新执行了一遍"查订单状态"的业务 SQL——高峰期这条 SQL 慢查询超时，回调抛异常返回 `UNKNOWN`。回查不应该是"重新执行业务"，而应该是"**查一张事务执行登记表**"：本地事务开始时插入（或更新）一条以业务单号为键的记录，状态只有 COMMIT/ROLLBACK 两态，回查只做一次主键点查。回查接口的复杂度必须压到接近零，因为它运行在你的主链路最脆弱的时候（超时、过载、依赖抖动全都可能命中）。

**第二处，回查上限把 UNKNOWN 消耗殆尽后强制回滚。** 慢查询持续了四十分钟，`RETRY_TIMES` 打满，Broker 投下墓碑——半消息永久作废，而本地事务早已提交。**这套机制的"最终防线"是回滚而不是无限重试**，也就是说过期未裁决的消息会被当作"大概率没提交"牺牲掉。评审时必问一句：你的回查预算（周期 × 次数）覆盖得住你最坏的业务依赖抖动吗？覆盖不住，就要在 check 回调里对 UNKNOWN 的持续出现打告警——让"对账不收敛"成为一个可观测事件，而不是等下游丢数据才发现。

顺带一个性能暗坑：`defaultCheck` 从持久化位点顺序扫 HALF 队列，而**已处置的 half 只是被 op 标记，并不从队列消失**。回查流量大的时段，每一轮都在重扫大量墓碑记录（`skipIfTransferred` 逐条比对 offset 表），HALF 队列越长越慢，形成回查延迟 → 更多 UNKNOWN 重试 → 队列更长的正反馈。运维上要么控制事务消息占比，要么关注 `HALF` topic 的堆积水位——它是这套对账模型的隐藏账单。

## 七、互斥与组合：事务消息不能和谁同桌

`sendMessageInTransaction` 在客户端有几条硬约束，理解它们要回到第三节的重投模型：

- **与顺序消息互斥**：顺序消息靠 `MessageQueueSelector` 把同一业务键钉死在一个队列；commit 重投走的是默认轮询路由，落点队列不由你控制——顺序性在裁决那一刻就断了。真要二者兼得，只能业务侧自增分区键并在消费端做有序重排。
- **与延迟消息可组合但有语义缝**：commit 重投时延迟等级保留，但延迟计时从 **commit 时刻**重新开始（storeTime 已刷新），不是从最初发送时刻。拿事务消息 + 延迟等级实现"事务后 N 秒必达"的团队，注意这个起点漂移。
- **广播消费不适用**：第 3 篇讲过广播进度在客户端本地文件，半消息的裁决链路与业务 topic 队列的绑定关系在广播模式下无人认领。

这些互斥不是 API 层的懒惰，而是"写入时分流 + 重投"模型的必然推论——凡是依赖"消息在哪个队列、以什么序存在"的特性，都会被重投破坏。**一个机制的能力边界，写在它的实现方式里，而不是文档的注意事项里。**

## 八、5.x 的新解：Pop 模式下的"原地翻转"

第 3 篇结尾预告过 5.x 的 Pop 消费模型，事务消息正是它最早的受益者。新实现里半消息**不再搬运到系统 topic**，而是直接写入原 topic，标记为"对 Pop 不可见"（复用 Pop 的 invisible time 机制）；commit 的动作从"重投一份"变成"翻转可见性"，回查依旧但不再需要 half/op 双队列对账。

对照本系列的视角，这是一次教科书级的架构收敛：4.x 的"换房间"方案是**在队列绑定消费模型的限制内**想出的办法（业务 CQ 里绝不能出现未提交条目，否则 offset 语义被打穿）；5.x 把消费模型换成服务端管理可见性的 Pop 之后，"原地翻转"就成了更便宜的正解——写一次、ID 不变、无墓碑重扫、回查压力陡降。**当你发现某个功能的实现异常别扭时，瓶颈往往在这个功能下面的那层抽象。**这句话既是读源码的方法，也是做架构复盘的方法。

## 九、架构师的五条带走

1. **先核对合同再选型**。事务消息是"裁决 + 对账"的最终一致机制，不是原子提交。可见性延迟下限 = 回查周期，把这一点写进你的下游 SLA，而不是写"事务消息保证一致性"。
2. **回查接口是生产代码里最脆弱的同步调用，复杂度必须为零**。用事务登记表 + 主键点查回答 COMMIT/ROLLBACK，绝不在回查里重放业务逻辑或调用外部服务。
3. **给对账不收敛装烟雾报警器**。UNKNOWN 连续出现次数、HALF topic 堆积水位、回查重数逼近上限——这三个指标任何一个异动，都意味着有消息正在滑向"被强制回滚"的暗面。
4. **幂等键选业务键，不选中间件键**。commit 重投会生成新 msgId，重试队列也是，任何拿 broker 生成 ID 做对账键的下游，在事务消息面前都会翻车。
5. **机制的能力边界藏在实现方式里**。顺序性与"重投"互斥、延迟计时从 commit 起算——选型评审时与其背注意事项表格，不如把实现模型讲一遍，边界自然浮现。

## 十、下一篇

事务解决的是"该不该出现"，下一篇解决"什么时候出现"。第 5 篇《定时与延迟——时间轮、SCHEDULE_TOPIC 与重试队列的指数退避》：18 个延迟等级为什么是硬编码的 topic 队列而不是任意时刻、`ScheduleMessageService` 的延迟表如何借 CommitLog 的时间戳做扫描游标、消费失败后 `%RETRY%` 队列的 delayLevel 递推公式、`maxReconsumeTimes` 耗尽后 `%DLQ%` 的接管流程——以及为什么"精确到秒的任意定时"在 4.x 里是一场和磁盘布局的战争，5.x 的 timer wheel 又是怎么终结它的。
