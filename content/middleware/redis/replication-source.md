---
aliases: ["/redis/replication-source/"]
weight: 7
title: "Redis 源码解析（七）：主从复制——psync、环形缓冲与『复制不是备份』"
date: 2026-12-11 09:00:00
description: "以 replication.c 为主线，拆解 Redis 主从复制：cron 驱动的握手状态机如何不阻塞事件循环、psync2 用 replid/replid2/offset 判定部分重同步、repl_backlog 环形缓冲如何把『能断多久』变成容量参数、无盘复制把磁盘摘出关键路径的取舍，以及异步复制下 min-slaves-to-write 与 WAIT 的一致性边界。Redis 源码系列收官。"
categories: [Redis]
tags: [Redis, 源码解析, 主从复制, psync, repl_backlog]
---

## 一、先把边界钉死：复制回答的是可用性，不是持久性

上一篇讲持久化，我把 backup / durability / HA 拆成了三个失效域。这一篇讲的主从复制，就落在 HA 那一格，而它恰恰是最容易被误用的一个。

带团队这些年，我在事故复盘会上听过太多次「我们挂了三个从节点，数据不会丢」。这句话错得很隐蔽：Redis 的复制默认是**异步**的，主库把命令发给从库就返回客户端，`appendfsync` 与 `repl-backlog` 都不提供落盘保证。一次机房断电，主库和从库的内存一起归零；一次误执行的 `FLUSHALL`，会通过同一条传播链路在一秒内同步到所有从库。**复制放大的是读能力与服务连续性，同时也放大了逻辑错误的破坏半径**。

真正能保证「不丢」的只有第六篇那两样东西（fsync 策略 + RDB/AOF），复制负责的是「主库挂了还能不能顶上」。把这两件事写进同一份运维方案却不加区分，就是给自己埋雷。

这一篇顺着 `replication.c` 把链路走完，也把前六篇全部串起来：握手挂在 serverCron 上（第五篇）、全量同步复用 `rdbSaveBackground` 与 COW（第六篇）、传播的命令是 SDS 与 robj（第一、四篇）、backlog 与 AOF 共用 `propagateNow` 这一个出口（第六篇）。源码主线读到这里才算收口。

## 二、握手：一个由 cron 驱动的可重入状态机

先看一句命令背后发生了什么：

```c
/* replication.c :: replicaofCommand() / replicationSetMaster() —— 简化 */
void replicationSetMaster(char *ip, int port) {
    server.masterhost = sdsnew(ip);        /* 第一篇：还是 SDS */
    server.masterport = port;
    if (server.master) freeClient(server.master);
    server.repl_state = REPL_STATE_CONNECT; /* 只置位，不连 socket */
}
```

注意它**没有做任何网络 I/O**。`REPLICAOF` 只是把状态机拨到起点，真正的连接由第五篇那个每 100ms 跑一次的 `serverCron` 推进：

```c
/* replication.c :: replicationCron() —— 由 serverCron 每 100ms 调用 */
if (server.repl_state == REPL_STATE_CONNECT) {
    if (connectWithMaster() == C_OK)
        server.repl_state = REPL_STATE_CONNECTING;
}
```

`connectWithMaster()` 用非阻塞 connect，成功后把 `syncWithMaster()` 注册成该 fd 的读写回调。之后每一步握手都是「事件到了推进一步、绝不等待」：

```c
/* replication.c :: syncWithMaster() —— 握手状态机，简化 */
switch (server.repl_state) {
case REPL_STATE_SEND_HANDSHAKE:      /* PING → AUTH → REPLCONF ... */
case REPL_STATE_RECEIVE_PING_REPLY:
case REPL_STATE_SEND_AUTH:
case REPL_STATE_SEND_PORT:           /* REPLCONF listening-port / ip */
case REPL_STATE_SEND_CAPA:           /* capa eof / capa psync2 */
case REPL_STATE_SEND_PSYNC:          slaveTryPartialResynchronization(c,0); break;
case REPL_STATE_RECEIVE_PSYNC_REPLY: /* +FULLRESYNC 或 +CONTINUE */
    ...
}
```

这是我特别想让年轻工程师看到的一段代码：**十几个网络往返，被拆成一个可重入的显式状态机，没有一处阻塞调用**。原因在第五篇已经交代过——单线程事件循环里，任何一次同步等 IO 都会让整库停摆。代价也很直白：状态散落在 `switch` 里，加一个握手步骤要同时改 enum、cron、回调三处，可读性和可维护性是用「绝不阻塞」换来的。架构上这类取舍没有银弹，只有约束优先级。

## 三、psync 的判据：两个 replid 与一个 offset

从库在 `SEND_PSYNC` 阶段发出 `PSYNC <replid> <offset>`，主库这一侧的判定是全篇最值得读的十几行：

```c
/* replication.c :: masterTryPartialResynchronization() —— 简化 */
if (strcasecmp(master_replid, server.replid) &&
    (strcasecmp(master_replid, server.replid2) ||
     psync_offset > server.second_replid_offset))
{
    goto need_full_resync;   /* 不是本代主、也不在上代主的有效区间内 */
}
if (!server.repl_backlog ||
    psync_offset < server.repl_backlog_off ||
    psync_offset > server.repl_backlog_off + server.repl_backlog_histlen)
{
    goto need_full_resync;   /* 要的起点已被环形缓冲覆盖 */
}
/* 命中：回 +CONTINUE，从 backlog 补发差额 */
addReplyReplicationBacklog(c, psync_offset);
```

两个条件，一句人话：**身份要对得上，起点要还留着**。

`replid` 是 40 字节随机串，标志「这一代主库的数据历史」；`replid2` 与 `second_replid_offset` 是 psync2（Redis 4.0 起）为故障切换留的后手——从库被提升为主库时调用 `shiftReplicationId()`，把老主的 replid 与切换时的 offset 记成 `replid2`，于是老主的其他从库连过来时，只要 offset 落在切换点之前，仍然能走部分重同步，不必全量。

这里有个很克制的 trade-off：**只记住上一代，不做多版本历史链**。够用（一次 failover 的常见拓扑），又不会让 runid 管理变成分布式共识问题。我评审自研同步方案时经常拿它当参照——把「需要记多少历史」压到刚好覆盖真实故障模式，比设计一个通用但复杂得多的版本图谱要划算。

## 四、repl_backlog：把「能断多久」变成一个容量参数

命中 `+CONTINUE` 靠的是那块环形缓冲。它不是什么精巧结构，就是第三、六篇反复出现的那个思路——**有界增量 + 覆盖写**：

```c
/* replication.c :: createReplicationBacklog() / replicationFeedSlaves() —— 简化 */
server.repl_backlog = zmalloc(server.repl_backlog_size);  /* 默认 1MB */
server.repl_backlog_idx = 0;
server.repl_backlog_off = server.master_repl_offset + 1; /* 最旧可用 offset */
server.repl_backlog_histlen = 0;

while (totlen) {
    size_t n = min(totlen, server.repl_backlog_size - server.repl_backlog_idx);
    memcpy(server.repl_backlog + server.repl_backlog_idx, p, n);
    server.repl_backlog_idx += n;
    if (server.repl_backlog_idx == server.repl_backlog_size)
        server.repl_backlog_idx = 0;                     /* 回环，覆盖最旧字节 */
}
server.master_repl_offset += totlen;
server.repl_backlog_histlen = min(server.repl_backlog_histlen + totlen,
                                  server.repl_backlog_size);  /* 上限即容量 */
```

主库的每个写命令，除了回客户端，还会同时喂给 backlog 与所有在线从库；从库断开后重连，只要 `master_repl_offset` 与自己的差距小于 `histlen`，差额就还在缓冲里。于是「允许从库断连多久」这个原本模糊的运维期望，被压缩成一个可计算的参数：

> `repl-backlog-size` ≥ 峰值写入速率 × 期望最大断连时长

1MB 默认值的意思是：写 10MB/s 的实例，断 0.1 秒就得全量同步。我见过生产上跨机房链路抖动 3 秒，触发一次几十 GB 的 `+FULLRESYNC`，紧接着 BGSAVE 的 COW 把内存打满、主库开始超时、更多从库掉线——**雪崩的起点往往只是一个没按带宽算过的默认值**。我的规约是：backlog 按「最大故障切换窗口 × 峰值写速率 × 2」配置，并把 `master_repl_offset` 与从库 `slave_repl_offset` 的差值做成持续告警，而不是等它触发全量同步才去看。

第六篇里 Redis 7.0 用 Multi-Part AOF 干掉了「无界 rewrite buffer」这个赌运气的结构；这里的 backlog 从一开始就是**有界、可覆盖、显式容量**的，代价说得很清楚：超出上界就退化成全量同步。两处放一起看，是同一种工程判断——宁可明确降级，不要无界缓冲。

## 五、全量同步与无盘复制：把磁盘从关键路径上摘掉

判据不满足，就回 `+FULLRESYNC <replid> <offset>`，主库起一次 BGSAVE：

```c
/* replication.c :: startBgsaveForReplication() —— 简化 */
if (server.repl_diskless_sync) {
    server.repl_state = REPL_STATE_WAIT_BGSAVE_START; /* 交给 cron 延迟调度 */
} else if (rdbSaveBackground(server.rdb_filename, ...) == C_OK) {
    /* 第六篇：fork + COW，落盘后再由 sendBulkToSlave() 读出发送 */
}
```

落盘路径要「fork → 写临时 RDB → 等完成 → 再读出来发给从库」，磁盘 IO 与两倍内存都在关键路径上。而 `repl-diskless-sync yes` 走 `rdbSaveToSlavesSockets()`：fork 出的子进程把 RDB 流**直接写进从库的 socket**，磁盘整段被摘掉；`repl-diskless-sync-delay`（默认 5s）则是故意等一等，让同一波重连的多个从库凑在一起复用一次 fork。

取舍我列清楚：
- **得到**：无磁盘 IO、无临时文件、同步时间对大实例显著缩短，机械盘/网络盘环境收益最大。
- **支出**：RDB 流走网络，多个从库同时全量会瞬时吃满带宽；delay 期间从库处于等待态；一旦传输中途断开，没有落盘文件可复用，只能重来。

一句话：**无盘复制把瓶颈从磁盘搬到了网络**，所以它是否划算，取决于你的网络余量是否比磁盘余量更充裕。别把它当"更先进"的默认开关。

## 六、命令传播：一份数据，三条去处

同步完成后，所有写命令都从同一个出口分发：

```c
/* replication.c :: propagateNow() —— 简化 */
if (shouldPropagateToAOF(target))      feedAppendOnlyFile(...);        /* AOF */
if (shouldPropagateToReplicas(target)) replicationFeedSlaves(...);     /* backlog + 从库 */
```

从库在主库眼里也是一个 `client`（`replstate = REPL_STATE_ONLINE`），命令通过 `addReply()` 写进它的输出缓冲——第五篇 `beforeSleep()` 里那次批量写回，同样服务于复制连接。级联复制（从库再挂从库）时，`replicationFeedSlavesFromMasterStream()` 把收到的字节流原样往下转发，不再解析成命令，这点在带宽规划上很容易被漏算。

## 七、ACK、min-slaves-to-write 与 WAIT：一致性旋钮的三个刻度

异步复制不是没有一致性旋钮，只是刻度有限：

- 从库每秒在 `replicationCron` 里回一次 `REPLCONF ACK <offset>`，主库据此更新 `repl_ack_off` 与 `repl_ack_time`，`repl_good_slaves_count` 就是「lag 小于 `min-slaves-max-lag`」的从库数。
- `min-slaves-to-write` / `min-slaves-max-lag`：健康从库不足时主库**拒绝写**（`NOREPLICAS`）。这是防脑裂的兜底——旧主被隔离后发现自己没有从库了，就不再接受写入，避免网络恢复时两个主都写脏。
- `WAIT <numreplicas> <timeout>`：由 `replicationCountAcksByOffset()` 统计已确认该 offset 的从库数，阻塞当前客户端直到达标或超时。

必须讲清边界：**WAIT 是「确认数」，不是「强一致」**。它不保证从库已落盘、不保证故障切换后数据不丢（选主看的是 offset，不是 WAIT 结果）；`min-slaves-to-write` 是拿**写入可用性**换**脑裂安全性**，配置太激进而从库抖动就会让主库整体不可写。CAP 里 Redis 复制默认站在 AP 一侧，这几个参数只是把旋钮往 C 拧了几格，绝不构成 CP 承诺——这一点在给业务方写 SLA 时必须写明，否则出事就是责任不清。

## 八、架构师视角

1. **先界定失效域，再谈方案。** 复制管 HA，fsync 管 durability，RDB 管 backup。任何「有从库所以不会丢」的论断，都要被追问一句：主库 fsync 开了吗？误删会被传播吗？
2. **把模糊期望压成可计算参数。** backlog 把「能断多久」变成 `size / 写入速率`，这是我最欣赏的一处设计。容量模型里凡是写不出公式的期望，最后都会变成事故报告里的「没想到」。
3. **绝不阻塞，就要接受状态机。** 单线程事件循环下，握手拆成十几个可重入状态是必然结果。抽象复杂度的账，要算在约束上，不要算在开发者水平上。
4. **有界优于无界，降级要显式可观测。** backlog 覆盖即全量、AOF 有 manifest、min-slaves 拒写——Redis 从不偷偷兜底，它把降级条件明码写进配置与 INFO，运维才有得监控。隐性降级比配置错误更危险。
5. **别把优化当默认。** 无盘复制只是换了瓶颈所在；psync2 只记一代历史。每个「更快」的选项都有明确的支出项，评审时要求把支出项一并写进方案。

## 九、系列收官与下一个系列

七篇走完，Redis 单机主线闭环：SDS（字节）→ dict / 跳表（容器）→ robj（对象）→ ae.c（调度）→ RDB/AOF（落盘）→ replication（多机）。这套顺序不是随意排的，正是源码阅读时依赖展开的方向；回头看第五篇的 beforeSleep、第六篇的 propagateNow，会发现每一篇都在给后一篇埋伏笔。

**下一个系列开 MySQL 源码**：仍按「先总纲与最基础数据结构、再逐层展开」的顺序，第一篇从一条 SQL 的完整调用链与 InnoDB 的页/表空间世界观入手，把后续索引、事务、redo/undo、锁的坐标系先立起来。文件夹 `content/mysql/`，同样以 weight 编号保证跟读顺序。
