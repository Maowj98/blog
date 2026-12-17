---
aliases: ["/redis/eventloop-source/"]
weight: 5
title: "Redis 源码解析（五）：事件循环——1500 行 ae.c 撑起的单线程帝国"
date: 2026-12-06 09:00:00
description: "以 ae.c / ae_epoll.c / server.c 的 beforeSleep 为主线，拆解 Redis 事件循环的完整节拍：文件事件与时间事件如何在一次循环里编排、beforeSleep/AfterSleep 钩子如何撑起 IO 线程协作、writable 事件的按需注册，以及单线程模型对『工作单元必须有界』这条铁律的代价与回报。"
categories: [Redis]
tags: [Redis, 源码解析, 事件循环, ae.c]
---

## 一、整个内核的心脏只有 1500 行

前四篇讲的都是"静态"：SDS 装字节、dict 装键值、跳表装排序、robj 管一生。从这篇开始讲"动"。Redis 单机百万 QPS 的调度核心，是一个和 epoll 几乎等薄的自研事件循环——`ae.c`（another event loop），加上平台后端总共不到 1500 行。带新人读源码时我坚持让他们从 ae.c 入门：**它是一份"事件循环该长什么样"的最小完备参考实现**，Netty、libuv、Go netpoll 的骨架你都能在这里找到雏形。

## 二、一个结构体：两个数组、一条链表、一对钩子

```c
typedef struct aeEventLoop {
    aeFileEvent *events;        /* 按 fd 索引的文件事件数组 */
    aeFiredEvent *fired;        /* 本轮被触发的 fd + mask */
    aeTimeEvent *timeEventHead; /* 时间事件：按到期时间无序的单向链表 */
    void *apidata;              /* epoll_create 之后的后端私有状态 */
    aeBeforeSleepProc *beforesleep;
    aeBeforeSleepProc *aftersleep;
    int stop;
} aeEventLoop;
```

值得注意的三个设计决定：

1. **文件事件用 fd 直接做数组下标**，不用哈希。`aeCreateFileEvent(el, fd, mask, proc, clientData)` 是一次 O(1) 数组写入。事件循环是每秒被调用百万次的热路径，这里省掉的每一个指针跳转都是真金白银——和第一篇 SDS 预分配、第三篇跳表"小 N 靠常数项"是同一本账。
2. **时间事件只是一条链表**，插入 O(1)、遍历 O(N)。为什么敢这么糙？因为 Redis 里时间事件只有**个位数**（serverCron、cronTimers、few 个辅助定时器）。用对数据结构的前提永远是先回答"规模多大"——这句话我评审设计文档时问过无数遍。
3. **beforesleep/aftersleep 是宿主注入的钩子**，ae.c 本身对 Redis 业务一无所知。这就是它能被独立复用的原因：一个 20 行的 socket 服务器只需要 `aeCreateFileEvent`，而 server.c 把整个数据库的心跳塞进钩子里。

## 三、一次循环的完整节拍

`aeMain` 就是 `while(!stop) aeProcessEvents(AE_ALL_EVENTS)`。一次迭代的顺序暗藏讲究：

```
① processTimeEvents()      —— 先跑掉所有已到期定时器，
                              并算出"距下一个时间事件还有多少毫秒"
② aeApiPoll(&tv)           —— epoll_wait(timeout = ①算出的值)
                              ← 没有这步的 tv，定时器就会睡过头
③ 遍历 fired[]             —— 按 EPOLLIN/EPOLLOUT 分发到
                              readQueryFromClient / clientCron 等 handler
④ 再 processTimeEvents()    —— poll 期间恰好到期的补跑
```

`ae_epoll.c` 是对 epoll 的近乎逐字封装：LT 模式（不用 EPOLLET），`EPOLLIN/EPOLLOUT` 直接映射到 `AE_READABLE/AE_WRITABLE`。有人问为什么不用 ET——因为 Redis 每个可读事件只 `read` 一次、读不完的下一轮 LT 会再叫醒；ET 要自己写 `while(read) == EAGAIN` 循环，还要处理半包拼装的复杂度，而 Redis 用客户端输入缓冲上限（`proto-max-query-length`）来兜底防洪，LT 的"温和重发"反而是更简单的正确性。**选择不是性能最优解，是复杂度最优解**——这笔账我在任何自研网络库里都会先算一遍。

读事件的核心 handler 是 `readQueryFromClient`：读 socket → 追加到 `client->querybuf` → `processInputBuffer` 解析（支持 pipeline 一次多条命令）→ 逐条 `processCommand` 执行。注意 pipeline 的单次读取上限 `read_querybuf_limit`（默认 1MB）——再快的解析也怕无界输入，这条"必须有界"的军规贯穿全系列。

## 四、beforeSleep：真正干活的那个钩子

`server.c` 的 `beforeSleep` 是 Redis 6.0 之后最有信息量的代码位置，核心动作是 `handleClientsWithPendingWritesUsingThreads`：

- 命令执行完，回复先进 `client->reply` 链表、client 挂入 `pending_push` 队列，**并不立即 write()**。
- beforeSleep 阶段统一尝试直接写 socket（大概率一次写完）；写不完的，才注册 AE_WRITABLE，等下一轮 poll 叫醒续写。
- 开了 IO 线程（`io-threads 4`）时，这一摊读写交给线程池，但**命令执行永远在主线程**。ae 主循环与 IO 线程之间靠 `pthread_barrier` 同步：主线程 beforeSleep 里等所有 IO 线程干完才进入 epoll_wait。

两个立刻能用的工程结论：

1. **writable 事件必须按需注册、写完即摘**。EPOLLOUT 在 LT 下永远就绪，常注册等于让 epoll_wait 空转打满 CPU。这是 Linux 网络编程十大经典事故之首，Redis 的代码就是标准答案。
2. **回复延迟一个循环周期是特性不是 bug**：攒到 beforeSleep 统一写，把同一轮 pipeline 产生的多条回复合成尽量少的 write syscall。做高吞吐服务端时,"每请求一次 syscall"和"每轮次一次 syscall"的差距，比任何锁优化都大。

## 五、serverCron：把"定时任务"塞进事件循环

`initServer` 里一行 `aeCreateTimeEvent(1000/server.hz, serverCron, ...)`（hz=10，即每 100ms），这个时间事件就是整个数据库的心跳：过期键主动清理、内存淘汰（`performEvictions`）、LRU 时钟推进、复制 backlog 检查、stats 采集、增量 resize dict（呼应第二篇 rehash）。

过期策略在这里讲才完整：**惰性删除**（每次 lookupCommand 前 `expireIfNeeded`）保证读路径零后台开销，**定时删除**（serverCron）保证不再被访问的键也能释放。activeExpireCycle 每秒跑 10 次、每次 CPU 预算不超过 25%、每库随机采样 20 个键踢掉已过期的——又是"采样近似"，和第四篇 24bit LRU 同一哲学：**精确的定时删除需要最小堆，为省内存换来的 CPU 确定性买单不值**。

## 六、单线程的阿喀琉斯之踵

事件循环的一切收益建立在"命令执行短"这个假设上，生产事故全部来自假设破产：

- `KEYS *` / 大 hash `HGETALL` / 大 zset `ZRANGE 0 -1`：一条命令霸占循环几百毫秒，超时的是**全部**客户端。SCAN 的 cursor+count 设计就是给这类需求"必须有界"的官方答案——每迭代一个桶，成本恒定，和渐进式 rehash 一脉相承。
- BLPOP/MULTI 的超时等待**不阻塞循环**：把 client 挂进 `blocking_keys`/`unblocked_keys` 字典、注册超时时间事件，循环照常运转。逻辑上阻塞、物理上异步——这就是事件驱动语言里 `async/await` 的原型。
- Lua 脚本是唯一的"计划外长任务"，Redis 用 `busyLoopCycle` 巡检脚本中的死循环并拒绝新命令（`BUSYSCRIPT`），但正常慢脚本无解，只能 `SCRIPT KILL`（未写入时）。团队规约里我直接把"脚本内禁止遍历大集合"列为红线。

## 七、架构师视角

1. **单线程是原子性设计，不是性能妥协。** 命令即事务：执行期间没有别人改 dict，所以不需要任何锁。代价被转嫁成一条团队纪律——**进入循环的工作单元必须有界**。Actor 模型、Netty per-channel executor 都在做同一笔交换。
2. **IO 线程的正确切法：并行 syscall，串行执行。** Redis 6 只把 read/write+协议解析扔给线程池，状态变更全留主线程，因此十年老代码一行不用加锁就吃到多核收益。给遗留单线程系统"加并发"时，先找这种**无共享状态的边界**，比大改并发模型便宜一个数量级。
3. **钩子让核心保持 dumb。** ae.c 不认识"客户端""复制""过期"，一切领域逻辑通过 beforeSleep/时间事件注入。写基础设施库时克制住把业务塞进内核的冲动——边界清晰比功能丰富活得久。
4. **定时器精度靠 poll timeout 反向控制。** 不是"闹钟线程+锁"，而是让 epoll_wait 的超时等于最近定时器到期时间——用等待机制本身调度定时任务，零线程、零锁。做单机调度器（如轻量 cron、本地限流桶）时这是我能想到最省的结构。

## 八、系列预告

事件循环让 Redis"动"了起来，但进程一死内存归零。下一篇进入第六站——**RDB/AOF 持久化**：fork 与写时复制如何造就"零阻塞快照"、AOF 三条刷盘策略（always/everysec/no）背后的 fsync 延迟账本、以及 Redis 7.0 多 AOF 文件系统（manifest + base/incremental）如何把重写做到不再赌运气。之后是主从复制与哨兵，收官 Redis 系列。
