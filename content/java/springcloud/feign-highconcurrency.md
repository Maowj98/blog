---
weight: 4
aliases: ["/posts/sc-feign-highconcurrency/"]
title: "Spring Cloud 高并发实战（三）：OpenFeign 调用层的超时、连接复用与重试设计"
date: 2026-11-29 15:08:00
description: "服务间调用是雪崩的主传播路径。讲透 Feign 的超时预算如何设置、连接池为什么默认形同虚设、重试在分布式下的放大效应，以及高并发下要不要换 HTTP 客户端。"
categories: [Java]
tags: [SpringCloud, Feign, 高并发, 超时重试]
---

## 一、故障传播的起点：一条没设超时的调用链

```text
A → B → C    全用默认超时(Ribbon/Feign 默认 connect 1s / read 1s? 不，Feign 默认 read 60s)
C 慢 → B 的 Tomcat 线程全部卡在 Feign 调用上 → B 线程池耗尽 → A 卡死 → 全链路雪崩
```

雪崩的传导介质不是"错误"，是**等待**。所以调用层第一军规：**任何远程调用必须有超时，且超时是预算制，不是随手填。**

## 二、超时预算制

全链路超时从入口倒推：

```text
网关总超时(如 3s)
  = 入口服务处理 + Σ(下游调用超时 + 重试放大)
```

原则：

1. **上游超时 > 下游超时 × 重试次数 + 下游超时**。否则下游还在正常干活，上游已放弃，产生"孤儿请求"和重复副作用。
2. 下游接口按 P99 的 2~3 倍设 read timeout，慢查询类接口单独设（Feign 支持按 client 配置）。

```yaml
feign:
  client:
    config:
      order-service:            # 按被调服务粒度
        connect-timeout: 500    # 建连：同机房 500ms 封顶，超了说明网络/下游 accept 出问题了
        read-timeout: 2000
        logger-level: basic
      report-service:
        connect-timeout: 500
        read-timeout: 10000     # 报表类接口单独放宽
```

## 三、连接池：默认配置是最大的坑

Feign 默认用 `URLConnection`——**没有连接池，每次调用新建连接**，高并发下 TIME_WAIT 堆积、端口耗尽。必须显式换 Apache HttpClient：

```xml
<dependency>
    <groupId>io.github.openfeign</groupId>
    <artifactId>feign-httpclient</artifactId>
</dependency>
```

```yaml
feign:
  httpclient:
    enabled: true
    max-connections: 1000       # 池总上限
    max-connections-per-route: 200   # 单下游上限：防止一个慢服务抽干全池
ribbon:
  ConnectTimeout: 500           # 注意：换成 httpclient 后以 feign 配置为准
```

配套 OS 层：

```bash
net.ipv4.ip_local_port_range = 1024 65535
net.ipv4.tcp_tw_reuse = 1
```

**max-connections-per-route 是隔离舱**：不设置时一个下游故障会把整个 client 池拖满，其他无辜下游也调不通。这个参数救过无数次场。

## 四、重试：放大效应与幂等前提

### 重试风暴公式

```text
10 个上游实例 × 3 次重试 × 各自重试 1 次 = 下游瞬时收到 30 倍流量
下游本来只是"有点慢"，被重试打死 → 正反馈雪崩
```

所以：

1. **默认关闭 Feign/Ribbon 重试**（`MaxAutoRetries=0`），只对幂等的 GET 类接口、且只重试"连接失败"（不是读超时！读超时说明请求可能已执行）。
2. 重试必须**带抖动退避**：

```java
@Bean
public Retryer backoffRetryer() {
    return new Retryer.Default(100, 1000, 3);  // 100ms 起，指数退避，封顶 1s，3 次
}
```

3. 更工业化的方案：把重试从 Feign 剥离，交给 **Spring Retry 并限定异常类型**（`RetryableException` 即连接类失败），业务异常/超时绝不重试。

```java
@Retryable(retryFor = {RetryableException.class},
           maxAttempts = 2, backoff = @Backoff(delay = 50, jitter = 100))
@CircuitBreaker(name = "order", fallbackMethod = "getOrderFallback")
public Order getOrder(String id) { return orderClient.query(id); }
```

重试与熔断配合的顺序：**熔断在外、重试在内层之前判定**——下游已熔断时直接走 fallback，不再浪费重试。

## 五、Feign 的高并发性能边界

压测基线（同机房、200 字节 JSON）：

```text
Feign(HttpClient) ≈ 2~4w QPS/节点，序列化与代理开销占大头
gRPC(如 Dubbo3)    ≈ 8~10w QPS/节点，长连接多路复用
```

结论：Feign 够用于绝大多数业务系统（瓶颈通常在下游而不是调用框架）。真要突破：

1. **接口聚合**：10 次小调用合并成 1 次批量接口——收益永远比换框架大。
2. 高频只读接口上缓存（下一篇）。
3. 核心链路换 gRPC/Dubbo Triple，非核心保留 Feign（Spring Cloud 支持共存）。

## 六、异步化：Feign + CompletableFuture

```java
@Async("rpcPool")   // 独立线程池：与业务池隔离，线程数 = 目标QPS × RT
public CompletableFuture<Order> getOrderAsync(String id) {
    return CompletableFuture.completedFuture(orderClient.query(id));
}
```

**线程池必须隔离**（Hystrix 线程隔离思想的延续）：调用外部慢接口的池与核心业务池分开，慢接口的线程占用不能传染。每个远程调用点的线程池上限 = 该调用目标 QPS × 目标 RT，超过就是排队。

## 七、小结

- 超时是预算制：上游 > 下游 × 重试次数，按 P99 定 read、按网络定 connect。
- 换掉默认 URLConnection，max-connections-per-route 做下游隔离。
- 重试默认关；开则幂等 + 退避 + 只重试连接失败。
- 熔断与重试组合时熔断优先短路。
- 性能不够先聚合接口和加缓存，最后才换 RPC 框架。
- 下一篇：Sentinel 的滑动窗口统计、熔断降级规则与集群限流。
