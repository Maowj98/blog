---
weight: 2
aliases: ["/posts/sc-gateway-highconcurrency/"]
title: "Spring Cloud 高并发实战（一）：Gateway 网关层的并发架构与调优"
date: 2026-11-29 15:00:00
description: "网关是高并发的第一道闸门。从 Reactor 线程模型、Netty 连接池参数、限流与鉴权的正确姿势，到 10 万 QPS 场景下的网关分层实践。"
categories: [Java]
tags: [SpringCloud, Gateway, 高并发, 限流]
---

## 一、为什么高并发系统先调网关

请求链路 `Client → LB → Gateway → 微服务` 里，网关是唯一"所有流量都要过"的点：它慢 1ms，全站 RT +1ms；它挂，全站挂。所以网关的调优目标是两个词：**自身无阻塞、流量有闸门**。

## 二、线程模型：先搞懂它不吃线程

Spring Cloud Gateway 基于 WebFlux/Reactor Netty：

```text
accept 线程（1~2个） → IO worker 线程（默认 = CPU 核数） → [禁止阻塞！]
```

**核心纪律：网关的 Filter 里不允许任何阻塞调用**——同步 JDBC、RestTemplate、`Thread.sleep`、甚至阻塞式 Redis 客户端都会占死 IO 线程。实测一个 Filter 里加 `redisTemplate.hasKey()`（同步），4 核机器压测吞吐从 8w 掉到 9k。

正确写法：

```java
// 用 Reactive 组件
@Autowired ReactiveRedisTemplate<String, String> redis;

Mono<Boolean> exists = redis.hasKey(channelKey(token));   // 非阻塞
```

线程数调优：

```yaml
spring:
  cloud:
    gateway:
      httpclient:
        pool:
          type: ELASTIC
```

```text
-Dreactor.netty.ioWorkerCount=16   # IO 线程，默认核数；确认瓶颈是 IO 而非 CPU 再加
```

## 三、下游连接池：最容易配错的地方

网关到微服务走 `HttpClient` 连接池，默认参数在高并发下非常保守：

```yaml
spring:
  cloud:
    gateway:
      httpclient:
        connect-timeout: 1000          # 建连超时：短！同机房 1s 足够
        response-timeout: 5s           # 整体响应超时：按业务 P99 放大
        pool:
          type: fixed                  # 生产用 fixed，杜绝弹性池雪崩
          max-connections: 500         # 每下游实例的并发连接上限
          acquire-timeout: 2000        # 从池取连接的等待上限
          max-idle-time: 30s           # ★ 必须 < 下游 Tomcat keepAliveTimeout
```

三条血泪规则：

1. **max-connections 是"每路由目标"不是全局**。50 个下游实例 × 500 = 理论 2.5w 连接，网关机器 `ulimit -n` 要跟上（至少 65535）。
2. **max-idle-time 必须显著小于下游的 keep-alive 超时**，否则网关复用了一个下游刚关闭的连接，压测时出现随机 `Connection reset by peer`——这是网关调优第一大玄学故障，本质是空闲连接竞态。
3. 取不到连接抛 `PooledConnectionAcquireTimeout`，表现为**503/超时但下游 CPU 很低**——看到"下游不忙上游超时"，先查连接池而不是下游线程池。

## 四、限流：网关做粗粒度，服务做细粒度

### RequestRateLimiter（Redis 令牌桶）

```yaml
spring:
  cloud:
    gateway:
      default-filters:
        - name: RequestRateLimiter
          args:
            redis-rate-limiter.replenishRate: 8000   # 稳态 QPS
            redis-rate-limiter.burstCapacity: 12000  # 突发容量
            key-resolver: "#{@ipKeyResolver}"
```

生产注意三点：

- **Redis 是单点**：用集群短链 + Lua（官方脚本已是 Lua 原子执行），Redis 抖动时限流器要设计为 fail-open（放行）而不是 fail-close（全拒）。
- `burstCapacity = 2×replenishRate` 起步，过大则限流形同虚设。
- 按用户/接口维度限流放**业务服务层**（Sentinel 参数限流），网关只做 IP/租户级粗限——网关内做业务维度查询会破坏无阻塞原则。

### 自定义 KeyResolver

```java
@Bean
KeyResolver userKeyResolver() {
    return exchange -> Mono.just(
        exchange.getRequest().getHeaders().getFirst("X-Uid") == null
            ? "anon" : exchange.getRequest().getHeaders().getFirst("X-Uid"));
}
```

## 五、鉴权与跨域的正确姿势

- JWT 校验放全局 `GlobalFilter`，**只做签名验证，不做远程查用户**；用户状态放服务层或用 Caffeine+Redis 二级缓存。
- CORS 用 `globalcors` 配置而不是手写 Filter 加 header——手写会与 Netty 的 preflight 处理冲突，出现偶发重复 CORS 头导致浏览器报错。

## 六、路由与负载均衡的高并发细节

```yaml
spring:
  cloud:
    gateway:
      routes:
        - id: order-service
          uri: lb://order-service
          predicates:
            - Path=/api/order/**
          metadata:
            response-timeout: 3000      # 路由级超时覆盖全局
            connect-timeout: 500
```

- **超时分级**：支付路由 8s、查询路由 1s。全局一刀切 = 慢接口拖垮全局连接池。
- LB 算法默认轮询；长尾延迟明显的下游换 `ResponseTimeLoadBalancer`（3.1+）或自研 P2C，**削掉慢实例对 P99 的贡献**。
- 服务实例列表变更期间，`lb://` 偶发 404/连接拒绝是正常现象，配合 Retry 全局过滤器（只对 GET/幂等接口，retry-exceptions 含 `java.net.ConnectException`）兜底。

## 七、10 万 QPS 的分层现实

单机网关到 3~5w QPS 后瓶颈通常在：TLS 握手（上移 LB 做 TLS 卸载）→ JSON 序列化 → Redis 限流 RTT。分层策略：

```text
DNS/LVS      : 抗连接洪峰
Nginx/OpenResty : TLS 卸载 + 静态 + 一级限流（shared dict 本地限流）
SCG 集群      : 业务路由/鉴权/灰度（多实例水平扩）
服务侧 Sentinel : 精细限流熔断
```

网关**水平扩容是无状态的正道**，单机压榨收益很低。

## 八、压测与观测清单

上线前必测指标：

```text
网关: CPU、reactor 线程 busy%、连接池 active/idle/pending、路由 RT 分位
下游: tomcat.threads.busy（验证没有把下游打满）
错误谱: 区分 5xx(下游) / 503(池满或熔断) / Connection reset(空闲竞态)
```

Micrometer 埋点：`spring.cloud.gateway.requests`（按路由 tag）直接给出每条路由的 QPS/RT，是容量规划第一数据源。

## 九、小结

- WebFlux 模型下，网关一切代码无阻塞是底线，一个同步调用就能让吞吐掉 8 倍。
- 连接池四参数：max-connections、acquire-timeout、response-timeout、max-idle-time，最后者管"随机 reset"。
- 限流分层：网关粗限保命，服务细限保体验。
- 路由级超时分级 + 幂等接口 Retry，是长尾与抖动的主要解药。
- 单机有天花板，水平扩容 + 前置 TLS 卸载才是高并发的正确叙事。
- 下一篇：注册中心 Nacos 在高并发下的推送风暴与实例治理。
