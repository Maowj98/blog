---
weight: 3
aliases: ["/posts/sc-nacos-highconcurrency/"]
title: "Spring Cloud 高并发实战（二）：Nacos 注册配置中心的容量与稳定性"
date: 2026-11-29 15:04:00
description: "注册中心在流量洪峰下如何不成为引爆点：AP/CP 选型、服务列表推送风暴、客户端缓存兜底、Nacos 集群容量参数，以及配置中心在万级实例下的长轮询优化。"
categories: [Java]
tags: [SpringCloud, Nacos, 注册中心, 高并发]
---

## 一、注册中心的高并发矛盾

稳态下注册中心几乎没有流量；**波动时它承受整个集群的集中压力**：

```text
发布/扩缩容/网络分区时：
  几百个实例同时上线/下线
  → 服务端集群状态变更
  → 推送给全部订阅者（可能上万个客户端）
  → 订阅者重新负载均衡、重连下游
```

这个链路上任何一个环节放大，都会演变成"服务雪崩前的推送风暴"。实战目标是：**变更收敛、推送降频、客户端兜底**。

## 二、AP 还是 CP：临时/持久实例的分裂

Nacos 的独特设计——两种健康模型：

| | 临时实例（默认） | 持久实例 |
|---|---|---|
| 健康检查 | 客户端心跳（BEAT） | 服务端主动探测 |
| 一致性 | AP（Distro 协议） | CP（Raft） |
| 故障表现 | 心跳超时摘除（默认 15s 不健康/30s 删除） | 强一致下线 |

**微服务注册一律用临时实例（AP）**：高并发场景下，注册中心"宁可短暂返回旧列表，不可拒绝服务"。CP 只适合配置、分布式锁这类少量强一致元数据。

推论：AP 下你的客户端**本来就要容忍最终一致**，别追求"下线秒级全网生效"，追求的是"下线后流量错误率可接受"。

## 三、推送风暴的治理

### 服务端

```properties
# Nacos 2.x：gRPC 长连接推送，替代 1.x 的 UDP，天然合并推送
nacos.naming.push.receiver-thread-counts
nacos.naming.expire-instance（临时实例过期）
```

1.x 时代经典问题：每次变更对每个订阅者全量推送 JSON，风暴明显。2.x 改为 **gRPC 双向流 + 增量事件 + 服务端聚合**，同一服务短时间多次变更会被合并成一次通知。上线 2.x 是治理推送风暴的第一步。

### 客户端（Spring Cloud Alibaba）

```properties
# 服务列表本地缓存兜底
spring.cloud.nacos.discovery.fail-fast=false
# 订阅端拉取间隔（2.x 推送模式下主要作为对账兜底）
spring.cloud.nacos.discovery.watch.delay=10000
```

关键机制：**客户端本地 snapshot + 推送**。推送丢失/服务端不可用时，客户端用缓存列表继续工作（stale 但可用）。高并发系统的注册中心故障策略应该是**"冻结 + 用旧列表"，而不是"清空 + 全 503"**——验证过的方法：压测中 kill 掉整个 Nacos 集群，业务流量应只出现连接层抖动而非雪崩。

## 四、发布时的流量切换实战

滚动发布 100 个实例，正确顺序让错误率 ≈ 0：

```text
1. 实例收到下线指令
2. 主动 deregister（而不是等心跳超时 30s）
3. 等待 ≥ 推送到达所有消费端 + 客户端处理时间（经验值 5~10s）
4. 开启"优雅停机"：拒绝新请求、在途请求跑完（对应 Boot graceful shutdown）
5. 进程退出
```

代码钩子：

```java
// 先摘流量再关容器
management.endpoint.shutdown.enabled=true
server.shutdown=graceful
spring.lifecycle.timeout-per-shutdown-phase=20s
```

配合网关 Retry（幂等接口），发布期用户侧基本无感。**"实例先杀进程后注销"是高并发下最常见的发布事故源**，流量打到已死连接，报错尖刺。

## 五、配置中心的高并发读

配置读取路径必须是"内存读"：

```text
应用启动: 全量拉取 → 落本地 snapshot 文件（容灾，Nacos 挂了也能重启）
运行期:   长轮询(gRPC) → 变更回调 → 更新内存 → 触发刷新
```

万级实例场景调优：

1. **刷新粒度**：`@RefreshScope` 是代理销毁重建，Bean 首次访问重新创建，高 QPS 接口上会抖动。**热点配置别用 @RefreshScope**，用 `@NacosConfigListener` 回调写 AtomicReference：

```java
@NacosConfigListener(dataId = "hot-rules.json", timeout = 5000)
public void onChange(String content) {
    rulesRef.set(parse(content));   // 原子替换，读方无锁
}
```

2. **配置拆分**：全局大配置 = 所有实例同时刷新 = 自造推送风暴。按模块/分组拆小。
3. **灰度发布**：配置 beta 按 IP 列表推送，先验证再全量。
4. 长轮询超时与 gRPC 心跳参数保持默认即可，Nacos 2.x 的连接模型已不是瓶颈；瓶颈永远是你的刷新逻辑（如全量重建线程池）。

## 六、容量参数速查

| 项 | 经验值 |
|---|---|
| Nacos 集群 | 3 节点起步，生产 5 节点（Raft 写配置） |
| 单节点服务数 | 内存 8G 约支撑数千服务 × 数十实例，重点盯 push 线程与 GC |
| 客户端连接 | gRPC 单连接多路复用，1w 实例 ≈ 1w 长连接，注意服务端 fd 上限 |
| 心跳 | 临时实例 5s；网络抖动大时调 `heartBeatTimeout` 而非加心跳频率 |

监控三件事：**服务列表变更速率、推送延迟 P99、gRPC 连接数/拒绝数**。

## 七、小结

- 注册发现用 AP（临时实例），接受最终一致，换取洪峰可用性。
- 2.x gRPC 推送 + 本地缓存兜底，把注册中心从"故障引爆点"降级为"变更通知器"。
- 发布正确姿势 = 主动注销 + 等待推送 + graceful shutdown + 幂等 Retry，缺一不可。
- 热点配置用监听器原子替换替代 @RefreshScope；大配置拆分是防自造风暴的第一原则。
- 下一篇：OpenFeign 与 RPC 调用层的超时、重试与连接复用。
