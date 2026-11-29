---
weight: 5
aliases: ["/posts/sc-sentinel-highconcurrency/"]
title: "Spring Cloud 高并发实战（四）：Sentinel 限流熔断的工业级配置"
date: 2026-11-29 15:12:00
description: "从滑动窗口统计原理到 QPS/线程数/熔断三套规则的正确参数，再到热点参数限流、系统自适应保护与集群限流的落地细节，附降级后的用户体验设计。"
categories: [Java]
tags: [SpringCloud, Sentinel, 限流, 熔断, 高并发]
---

## 一、Sentinel 的统计模型：为什么它能扛高并发

Sentinel 资源调用统计基于 **LeapArray 滑动窗口**：

```text
1s 窗口 = 2 个 500ms bucket（可配）
每个 bucket: pass(通过) / exception / block / RT —— LongAdder 累加，写竞争极低
窗口滚动: 环形数组原地重置，无锁读快照求和
```

对比固定窗口（整秒清零、临界突刺问题）和 Hystrix 的滚动计数，LeapArray 在 10w+ QPS 下单资源统计开销约几十纳秒。**先记结论：Sentinel 的统计本身不是瓶颈，规则配错才是。**

## 二、流控规则的三个维度

```java
new FlowRule("createOrder")
    .setCount(5000)                 // 阈值
    .setGrade(RuleConstant.FLOW_GRADE_QPS)
    .setControlBehavior(RuleConstant.CONTROL_BEHAVIOR_WARM_UP_RATE_LIMITER)
    .setWarmUpPeriodSec(10)
    .setStrategy(...).setRefResource(...);
```

### 1. 阈值怎么定：压测，不是拍脑袋

```text
count = 单实例容量压测值(P99 达标下最大 QPS) × 实例数 × 0.7(安全水位)
```

集群 20 实例、单机压到 3000 QPS 见顶 → 集群限 4w，日常水位保持 30% 以内。

### 2. 流控效果三选一（对应三类业务）

| 效果 | 原理 | 适用 |
|---|---|---|
| 快速失败 | 超阈值直接 BlockException | 普通接口，宁可报错不排队 |
| Warm Up | 阈值从 count/(c=3) 冷启动爬升到 count | 缓存未预热的实例、连接池冷启动 |
| 排队等待 | 漏桶匀速放行（maxQueueingTimeMs 封顶） | 秒杀削峰、下游写库能力恒定 |

Warm Up 解决的是经典事故：**新扩容实例冷 JVM 直接分满流量 → GC 风暴 → 健康检查摘除 → 循环扩缩**。没有配 Warm Up 的自动扩缩容等于自残。

排队等待注意：`maxQueueingTimeMs` 必须 < 上游超时，否则请求排着排着上游已超时，纯粹浪费。

### 3. 线程数模式

`FLOW_GRADE_THREAD`：并发线程数阈值 ≈ 容量模型 `QPS × RT(s)`。适合**保护资源而非流量**——下游依赖的 DB 连接只有 100 个，那么入口线程数限流比 QPS 限流更直接。

## 三、熔断降级：比限流更重要的保命规则

```java
new DegradeRule("payGateway")
    .setGrade(CIRCUIT_BREAKER_GRADE_RT)
    .setCount(500)          // 慢调用 RT 阈值 500ms
    .setSlowRatioThreshold(0.6)  // 慢调用比例 60% 触发
    .setMinRequestAmount(50)     // ★ 统计最低样本量
    .setStatIntervalMs(10000)
    .setTimeWindow(30);          // 熔断 30s，之后进入半开
```

三个参数最容易错：

1. **minRequestAmount**：不设它，低峰期 5 个请求错了 3 个就熔断全站。样本量随容量设（QPS×窗口 的 10% 量级）。
2. **半开探测**：熔断窗口过后放 1 个真实请求试探（无独立探测流量），成功即恢复——所以恢复期可能有毛刺，对毛刺敏感的服务 timeWindow 设长一点。
3. **异常比例 vs 异常数**：生产一律用比例，异常数在 QPS 波动下完全失真。

熔断后的 fallback 设计是产品问题不是技术问题：

```java
@SentinelResource(value = "itemDetail", blockHandler = "degraded")
public Item detail(String id) { ... }

public Item degraded(String id, BlockException ex) {
    return cacheItem(id);        // 一: 缓存旧数据（详情页）
    // 或: 返回精简视图          // 二: 功能降级（评价/推荐模块砍掉）
    // 或: 转异步队列            // 三: 写操作排队补偿（下单）
}
```

## 四、热点参数限流：秒杀的核心防线

```java
new ParamFlowRule("seckill:query")
    .setParamIdx(0)                    // 第 0 个参数: itemId
    .setCount(10000)                   // 默认单参数值 QPS
    .setParamFlowItemList(List.of(
        new ParamFlowItem("8888", 500, TokenType.INTEGER)  // 个别超热门商品单独压阈值
    ));
```

原理是参数维度的 LRU + 滑动窗口统计（Guava Cache 风格）。**同一商品 ID 打到任意实例都单独计数**，解决"全局限 1w 但 9000 流量集中在一个 SKU"击穿下游的问题——这是 URL 维度限流做不到的。

## 五、系统自适应保护：兜底闸门

```java
new SystemRule().setBbrScore?...  // 2.x 用 load + RT + QPS + 入口比例四维
```

按 CPU load、平均 RT、整体 QPS 自动调节入口通过量（类 BBR 思想）。作用：规则漏配、流量形态突变时的最后防线。**每台机器都要开**，它是单机视角的系统保命阀，与集群限流互补。

## 六、集群限流的落地选择

| 模式 | 原理 | 问题 |
|---|---|---|
| 单机阈值 | count 填单机容量 | 实例数变化阈值失真 |
| 集群总阈值(token server) | 全局令牌桶 | server 单点 + 每次判断一跳 RPC，**10w QPS 级 token server 自身成瓶颈** |

工业实践：**总量 = 单机阈值 × 当前实例数，用弹性思想折算**（Sentinel 控制台支持集群流控 + 自动扩缩容适配）。对超大规模流量，干脆分层：Nginx 层粗限 + 单机精确限，比追求全局精确更稳。全局"精确"往往不值得那个跨网络 RTT。

## 七、规则持久化：忘掉控制台手点

控制台默认内存规则，**服务重启全丢**——高并发系统的定时炸弹。接 Nacos 数据源：

```yaml
spring:
  cloud:
    sentinel:
      datasource:
        flow:
          nacos:
            server-addr: nacos.prod
            data-id: ${spring.application.name}-flow-rules
            rule-type: flow
            flow-rules: [...]   # 由运维平台写入 Nacos，双向同步
```

配合发布平台做规则版本化 + 变更审计。容量变更（改阈值）应当像发代码一样走 review。

## 八、小结

- LeapArray 决定 Sentinel 统计扛得住，参数配错才出事。
- 阈值来自压测 ×0.7；Warm Up 保冷启动，排队漏桶保下游恒定吞吐。
- 熔断用比例 + 样本量下限，半开毛刺要预期；fallback 是产品设计。
- 热点参数限流防单 SKU 击穿；系统保护规则人人开启。
- 集群限流别迷信全局精确，分层限流更稳；规则必须持久化到 Nacos 并进版本管理。
- 下一篇收官：用一套"秒杀"端到端场景把缓存、MQ、限流、隔离串成完整的高并发链路。
