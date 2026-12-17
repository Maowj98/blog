---
aliases: ["/redis/persistence-source/"]
weight: 6
title: "Redis 源码解析（六）：持久化——fork、fsync 与一次和磁盘的谈判"
date: 2026-12-07 09:00:00
description: "以 rdb.c / aof.c / bio.c 为主线，拆解 Redis 持久化的三本账：fork + 写时复制如何用操作系统能力换来『零阻塞快照』及其 2 倍内存与 THP 悬崖、appendfsync 三档策略背后的 fsync 延迟与 RPO 取舍、以及 Redis 7.0 Multi-Part AOF（manifest + base + incr）如何用『不可变基线 + 有界增量 + 原子指针』重写掉那个靠运气的 rewrite buffer。"
categories: [Redis]
tags: [Redis, 源码解析, 持久化, RDB, AOF, fork]
---

## 一、先厘清三个被混为一谈的词

上一篇讲事件循环，Redis 终于"动"了起来。但进程一重启，内存里的一切归零。做了这么多年架构，我评审存储方案时第一件事就是把三个词拆开：**backup（备份）、durability（持久化）、HA（高可用）是三个不同的失效域**。RDB 是某一时刻的快照，适合备份与灾备；AOF 是操作日志，缩小宕机丢失窗口；主从复制管的是"机器挂了还能不能服务"，它**不保证数据落盘**——主库 `appendfsync no`、从库同样配置，一次机房断电照样全丢。生产上最常见的低级事故，就是把"挂了三个从节点"当成"数据不会丢"。

这一篇顺着 `rdb.c` / `aof.c` / `bio.c` 把这三本账算清楚，也顺带把前五篇串起来：aof_buf 是 SDS（第一篇）、快照遍历的是 dict（第二篇）、rdbSaveObject 认的是 encoding（第四篇）、flush 挂在 beforeSleep 与 serverCron 上（第五篇）。源码主线读到这里，才第一次闭环。

## 二、RDB：把快照外包给操作系统

RDB 最精妙的地方，是它几乎没有自己实现"一致性快照"，而是直接借了 `fork()` 的写时复制（COW）：

```c
/* rdb.c :: rdbSaveBackground() —— 简化 */
int rdbSaveBackground(int rsi, int flags) {
    pid_t childpid = redisFork(CHILD_TYPE_RDB);
    if (childpid == 0) {
        /* 子进程：拿到 fork 瞬间的内存视图，慢慢写临时 RDB 文件 */
        int retval = rdbSave(server.rdb_filename, rsi, flags);
        exitFromChild((retval == C_OK) ? 0 : 1);
    } else {
        /* 父进程：只记一笔账，立刻回事件循环，不阻塞任何请求 */
        server.rdb_child_pid = childpid;
        updateDictResizePolicy();   /* 有子进程时禁止 dict 主动 resize */
        return C_OK;
    }
}
```

父进程继续处理命令，写的内存页由内核按需复制一份给子进程；子进程看到的是**冻结在 fork 那一刻**的数据集。写文件的活儿在 `rdbSaveRio()` 里，本质是一次 dict 遍历：

```c
/* rdb.c :: rdbSaveRio() —— 把每个键值对编码成 RDB opcode 流 */
dictIterator *di = dictGetSafeIterator(db->dict);
while ((de = dictNext(di)) != NULL) {
    sds keystr = dictGetKey(de);        /* 第一篇：键是 SDS */
    robj *o = dictGetVal(de);           /* 第四篇：值是 robj */
    if (rdbSaveKeyValuePair(rio, keystr, o, expiretime, dbid) == -1)
        goto werr;                      /* 内部按 OBJ_ENCODING 分派 rdbSaveObject */
}
```

`updateDictResizePolicy()` 那一行容易被忽略，却正是第二篇渐进式 rehash 的伏笔：**有 COW 子进程时禁止主动缩表**，否则父进程每搬一个桶就多复制一批页，快照期间的内存会被 rehash 放大。触发条件在 `serverCron` 里校对 `saveparams`（`save 900 1` 之类）与 `server.dirty` 计数器——第五篇那个每 100ms 跑一次的心跳，在这里落了地。

## 三、COW 不是免费的：2 倍内存与 THP 悬崖

这是我带团队时必讲的一笔账。COW 用"一次系统调用"换来了零阻塞快照，代价全部转移到了容量模型上：

- **内存峰值逼近 2 倍**。写密集实例在 BGSAVE 期间，被改写的页都要复制一份。很多人按"数据集 10G 就配 12G 内存"上线，一到整点 BGSAVE 就 OOM。我的规约是：**开 RDB 的实例至少留 50% 内存余量**。
- **THP 是隐藏悬崖**。开了 Transparent Huge Pages，COW 的粒度从 4KB 变成 2MB，一次写放大 512 倍，`latest_fork_usec` 能从毫秒飙到秒级，主线程直接出现长尾超时。Redis 官方启动日志那条 WARNING 不是洁癖，是血泪。
- **`vm.overcommit_memory=0`** 时，内核按"父子两份都算"估算，fork 可能直接 `Cannot allocate memory` 失败，BGSAVE 静默不生效。生产必须设 1，并盯住 `rdb_last_bgsave_status`。

一条判断标准：**fork 的收益是"实现简单"，支出是"内核参数与内存余量必须进容量模型"**。天下没有白借的 OS 能力。

## 四、AOF：write() 不是边界，fsync 才是

RDB 丢的是"上次快照以来"的全部写入，窗口太大。AOF 的思路是记命令日志，但这里有个几乎所有新手都会踩的认知坑：**`write()` 成功只代表数据进了内核页缓存，不代表落盘**。真正的持久化边界是 `fsync()`。

```c
/* aof.c :: feedAppendOnlyFile() —— 命令执行后，先攒进 aof_buf */
void feedAppendOnlyFile(int dictid, robj **argv, int argc) {
    sds buf = sdsempty();
    buf = catAppendOnlyGenericCommand(buf, argc, argv);   /* 还原成 RESP 文本 */
    if (server.aof_state == AOF_ON)
        server.aof_buf = sdscatlen(server.aof_buf, buf, sdslen(buf));  /* SDS 追加 */
    if (server.aof_child_pid != -1)
        aofRewriteBufferAppend(buf, sdslen(buf));         /* 重写期增量，见第六节 */
    sdsfree(buf);
}
```

真正刷盘的是挂在 `beforeSleep` / `serverCron` 上的 `flushAppendOnlyFile()`：

```c
nwritten = aofWrite(server.aof_fd, server.aof_buf, sdslen(server.aof_buf));
if (server.aof_fsync == AOF_FSYNC_ALWAYS) {
    redis_fsync(server.aof_fd);                 /* 主线程同步等磁盘，每条命令一次 */
} else if (server.aof_fsync == AOF_FSYNC_EVERYSEC
           && server.unixtime > server.aof_last_fsync) {
    if (!sync_in_progress)
        aof_background_fsync(server.aof_fd);  /* 丢给 bio 后台线程，主线程不等 */
    server.aof_last_fsync = server.unixtime;
} /* NO：连 fsync 都不做，落盘时机完全交给内核 */
```

## 五、everysec 是一份 RPO 合同，不是性能开关

三档策略我从不让团队当成"调参"，而要当成**业务签字确认的 RPO（恢复点目标）**：

| 策略 | 落盘主体 | 最坏丢失 | 代价 |
|:---|:---|:---|:---|
| `always` | 主线程每条命令 fsync | ≈ 0 | 吞吐被磁盘 IOPS 锁死 |
| `everysec` | bio 后台线程每秒 | 1s（尾延迟下 2s） | 绝大多数业务的理性默认 |
| `no` | 内核自行决定 | 数十秒 | 只适合纯缓存 |

`everysec` 有个隐蔽的长尾：bio 线程若上一次 fsync 卡在慢盘上超过 2 秒，前台 `flushAppendOnlyFile` 会**停止推迟、同步等待**，磁盘延迟直接穿透成主线程卡顿。共享云盘、RAID 卡电池充放电、邻租户打满 IOPS，都会触发。所以 `no-appendfsync-on-rewrite` 才会存在——重写期间显式暂停主线程 fsync 以保住延迟，**代价是这段窗口的 RPO 变大**。这是"主动降级 durability"，可以接受，但必须写进 SLA 且可观测；隐性降级才是事故之源。

## 六、AOF 重写：7.0 之前那个"靠运气"的增量缓冲

AOF 只增不改，`SET k 1` 重复一万次就存一万条，必须重写压缩成当前数据集的等价命令。7.0 之前的实现有个结构性缺陷：

```c
/* 父进程：重写期间的新写命令，除了写旧 AOF，还要攒进一块无界内存 */
if (server.aof_child_pid != -1)
    aofRewriteBufferAppend(buf, sdslen(buf));   /* 链表式 block，无上界 */

/* 子进程收尾：靠 3 条管道把父进程攒的增量读回来，追加到新 AOF */
while (1) {
    int nread = read(server.aof_pipe_read_data_from_parent, buf, sizeof(buf));
    if (nread <= 0) break;
    if (rioWrite(&aof, buf, nread) == 0) goto werr;
}
```

子进程用 `rewriteAppendOnlyFile()` 快照式重写，父进程把期间所有写命令**双写**：一份进旧 AOF，一份进 `aof_rewrite_buf_blocks`。等子进程写完，父进程把这块缓冲通过管道灌进新文件、再原子 rename。问题一目了然：**重写越久、写越猛，这块内存越大，且没有上界**。大实例高写入时 OOM 全靠"赌这段时间流量不大、管道不堵"。我见过最惨的一次是 60G 实例重写两小时，增量缓冲吃满内存被 OOM killer 干掉，重写白跑。

## 七、Redis 7.0 Multi-Part AOF：把重写改造成 checkpoint + WAL

7.0 直接拆掉了 rewrite buffer，改成三件套：

```
appendonlydir/
├── appendonly.aof.manifest          # 原子切换的"指针"
├── appendonly.aof.1.base.rdb        # 不可变基线（混合模式下是 RDB 二进制）
└── appendonly.aof.1.incr.aof        # 有界增量，继续追加
```

manifest 内容就是一份清单：

```
file appendonly.aof.1.base.rdb seq 1 type b
file appendonly.aof.1.incr.aof seq 1 type i
```

重写流程变成：① 新开一个 incr 文件承接重写期间的增量（**增量落文件，不再落无界内存**）；② 子进程把当前数据集写成新的 base；③ 收尾时写临时 manifest 再 `rename()` 原子替换，旧文件异步回收。

这一改，三个性质同时成立：增量有上界、重写失败可回退到旧集合、旧文件不阻塞重写收尾。别把它当成 Redis 独有的小优化——**「不可变基线 + 有界增量日志 + 原子指针」就是 LSM compaction、Kafka segment、MySQL checkpoint+redo、Raft snapshot+log 的同构解**。任何"需要在线重写大状态"的系统，只要发现自己在攒一块无界增量缓冲，就该换这套结构。这是本篇最值得抄走的一条。

## 八、混合持久化与恢复路径

`aof-use-rdb-preamble yes`（7.0 默认）让 base 文件直接写成 RDB 二进制：重写更快、体积更小、恢复时 `rdbLoad()` 比逐条重放 AOF 命令快一个数量级，incr 部分仍是文本命令。本质是**两种格式各取所长**——RDB 负责紧凑快照，AOF 负责增量。代价也明确：AOF 不再是纯文本，不能肉眼读、不能手工改，排查问题时得靠 `redis-check-aof`。

启动恢复顺序：读 manifest → 加载 base → 重放所有 incr。注意加载时会重新构建 robj 与编码（第四篇），所以跨版本迁移的编码兼容坑都藏在这一步。

## 九、架构师视角

1. **借 OS 能力，就要为最坏情况预留资源。** fork+COW 是"用一次系统调用换一致性快照"的典范，但 2 倍内存、THP、`overcommit` 三件事必须进容量模型与开机检查清单。简单的实现从来不是免费的。
2. **fsync 才是持久化边界。** 这句话在 MySQL redo、Kafka、RocksDB WAL 里一字不差。先让业务确认"能丢多少"，再选 `appendfsync` 档位；反过来先调参后补 SLA，出事就是责任不清。
3. **无界增量缓冲是抽象错误的信号。** 7.0 的 manifest 方案把"赌运气"变成"可回退、有上界、可延迟回收"。当重写流程开始依赖一块不断膨胀的内存，别去调大它，去换结构。
4. **backup / durability / HA 分别作答。** 三者覆盖不同失效域，运维方案里任何"我们有从库所以数据不会丢"的论断，都要被追问一句：主库 fsync 开了吗？
5. **维护期降级必须显式且可观测。** `no-appendfsync-on-rewrite` 是合理的工程取舍，但取舍要写进 SLA、要有监控看见它生效。隐性降级比配置错误更危险。

## 十、系列预告

到这里，Redis 单机从字节（SDS）、容器（dict/跳表）、对象（robj）、调度（ae.c）到落盘（RDB/AOF）就闭环了。下一篇进入第七站——**主从复制**：全量同步的 RDB 与 `repl_backlog` 环形缓冲、`psync` 部分重同步的判据与 runid/offset、无盘复制（diskless）的取舍，以及"复制不是备份"这条在生产上被反复验证的边界。Redis 源码系列收官。
