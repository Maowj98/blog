---
weight: 1
aliases: ["/posts/spring-cloud/"]
title: "Spring Cloud 微服务实战：注册中心、OpenFeign、Gateway 与熔断限流"
date: 2026-11-29 10:20:00
description: "以 Spring Cloud Alibaba 为主线，梳理服务注册发现（Nacos）、声明式调用（OpenFeign）、网关（Gateway）、容错（Sentinel）与分布式事务的整体架构。"
categories: [Java]
tags: [SpringCloud, Nacos, OpenFeign, Gateway, Sentinel, 微服务]
---

## 一、微服务全景图

```text
                 ┌────────────┐
 客户端 ────────▶ │  Gateway   │  路由 / 鉴权 / 限流
                 └─────┬──────┘
                       ▼
   ┌──────────┐   ┌──────────┐   ┌──────────┐
   │ 订单服务 │──▶│ 库存服务 │──▶│ 用户服务 │    ← OpenFeign 互相调用
   └────┬─────┘   └────┬─────┘   └────┬─────┘
        └───────────────┼──────────────┘
                        ▼
                ┌───────────────┐   ┌─────────────┐
                │ Nacos 注册/配置│   │ Sentinel    │  熔断/限流
                └───────────────┘   └─────────────┘
```

| 能力 | Netflix 系（旧） | Alibaba 系（主流） |
|---|---|---|
| 注册/配置中心 | Eureka（已停更） | **Nacos** |
| 服务调用 | Ribbon（停更） | **OpenFeign / LoadBalancer** |
| 熔断限流 | Hystrix（停更） | **Sentinel** |
| 网关 | Zuul 1 | **Spring Cloud Gateway** |
| 分布式事务 | — | **Seata** |

技术选型看社区活跃度：Spring Cloud 2023+ 已移除 Netflix 组件，新项目直接上 SCA（Spring Cloud Alibaba）。

## 二、Nacos：注册中心 + 配置中心二合一

### 服务注册与发现

服务启动时把自己（IP:Port）注册到 Nacos，并周期性心跳；消费者拉取实例列表**本地缓存**后负载均衡调用——这就是 AP 模型：短时不一致换取高可用。

```yaml
spring:
  cloud:
    nacos:
      discovery:
        server-addr: nacos.prod:8848
        namespace: prod          # 环境隔离
        group: TRADE             # 业务分组
```

临时实例走 **CP 还是 AP**：临时实例（默认，心跳）是 AP，持久实例（gRPC）偏 CP。

### 配置中心

```yaml
spring:
  config:
    import: optional:nacos:order-service.yaml
```

配置支持 **动态刷新**：Bean 上加 `@RefreshScope`，Nacos 控制台改配置后秒级生效，不用重启。生产要点：namespace 隔离环境、灰度发布配置、监听 `ConfigChangeListener` 处理刷新失败。

## 三、OpenFeign：声明式 HTTP 调用

接口 + 注解即得到 HTTP 客户端，自动整合负载均衡：

```java
@FeignClient(name = "stock-service", path = "/stock")
public interface StockClient {
    @PostMapping("/deduct")
    DeductResult deduct(@RequestBody DeductReq req);
}
```

调用链：接口代理 → LoadBalancer 选实例 → HTTP 请求。

### 实战三件套

**1. 请求头透传**（Token 传给下游）：

```java
@Bean
RequestInterceptor authInterceptor() {
    return template -> {
        var req = ((ServletRequestAttributes)
            RequestContextHolder.getRequestAttributes()).getRequest();
        String token = req.getHeader("Authorization");
        if (token != null) template.header("Authorization", token);
    };
}
```

**2. 超时与重试**：Feign 默认读超时 60s 太长，务必按接口收紧；**写接口不要开重试**（防重复扣款）。

**3. 降级**：配合 Sentinel 的 `fallback`，下游挂时返回兜底数据而不是级联雪崩。

## 四、Spring Cloud Gateway：流量入口

三大概念：**Route（路由）= Predicate（断言）+ Filter（过滤器）**。

```yaml
spring:
  cloud:
    gateway:
      routes:
        - id: order-route
          uri: lb://order-service      # lb:// 走注册中心负载均衡
          predicates:
            - Path=/api/order/**
            - After=2026-01-01T00:00:00+08:00[Asia/Shanghai]
          filters:
            - StripPrefix=1
            - AddRequestHeader=X-From, gateway
            - name: RequestRateLimiter
              args:
                redis-rate-limiter.replenishRate: 100
                redis-rate-limiter.burstCapacity: 200
```

鉴权写全局过滤器（实现 `GlobalFilter`，解析 JWT、拒绝非法请求——注意网关放行 `/actuator/health` 等内部路径要白名单管理）。Gateway 基于 **WebFlux 响应式**，过滤器里**不能阻塞**（同步 JDBC 会拖垮 EventLoop）。

## 五、Sentinel：熔断与限流

与 Hystrix 的「线程隔离」不同，Sentinel 用**信号量 + 滑动窗口统计**，更轻量。

核心能力：

- **限流**：QPS 阈值、预热（冷启动保护）、排队（匀速）
- **熔断降级**：慢调用比例 / 异常比例触发熔断，半开探测恢复
- **热点参数限流**：针对商品 ID 这类热点 key 单独限流
- **系统自适应保护**：按 Load / RT 全局兜底

```java
@SentinelResource(value = "deductStock",
                  blockHandler = "onBlock",      // 被限流时
                  fallback = "onError")          // 业务异常时
public DeductResult deduct(DeductReq req) { ... }
```

规则存 Nacos 持久化（`sentinel-datasource-nacos`），否则重启规则全丢。

## 六、分布式事务：先想清楚再上 Seata

微服务下本地事务失效。优先级建议：

1. **能不用就不用**：合理划分服务边界，用「最终一致」替代强一致
2. **本地消息表 / RocketMQ 事务消息**：异步解耦场景首选
3. **Seata**：需要同步强一致时再用。AT 模式（默认）自动生成前后镜像、全局锁，业务零侵入；TCC 性能更高但要写 Try/Confirm/Cancel 三接口

Seata AT 的关键前提：所有表必须有主键、 undo_log 表、隔离级别读已提交。

## 小结

- Nacos = 注册 + 配置双中心，namespace 隔离环境是底线
- Feign 记住透传、超时收紧、写不重试三件事
- Gateway 做统一入口，但别把业务逻辑塞进网关
- 熔断限流防的是「雪崩」，规则要持久化
- 分布式事务是架构缺陷的补偿，边界划好才能少用