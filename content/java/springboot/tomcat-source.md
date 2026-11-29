---
weight: 5
aliases: ["/posts/spring-boot-tomcat-source/"]
title: "Spring Boot 源码解析（四）：内嵌 Tomcat 是如何被启动的"
date: 2026-11-29 14:18:00
description: "从 onRefresh() 到 TomcatServletWebServerFactory.getWebServer()，拆解内嵌 Tomcat 的创建时序、Connector 线程池配置落点，以及优雅停机与启动慢的真实原因。"
categories: [Java]
tags: [SpringBoot, 源码解析, Tomcat, 内嵌容器]
---

## 一、入口：refresh() 第 10 步

第一篇留了个扣：内嵌容器在容器刷新的 `onRefresh()` 阶段启动。源码链路：

```java
// ServletWebServerApplicationContext
@Override
protected void onRefresh() {
    super.onRefresh();
    createWebServer();
}

private void createWebServer() {
    WebServer webServer = this.webServer;
    ServletContext servletContext = getServletContext();
    if (webServer == null && servletContext == null) {
        StartupStep createWebServer = getApplicationStartup().start("spring.boot.webserver.create");
        // ★ 拿到 ServletWebServerFactory（自动配置出来的 TomcatServletWebServerFactory）
        ServletWebServerFactory factory = getWebServerFactory();
        createWebServer.end();
        // ★ 创建 WebServer —— Tomcat 实例、Connector 都在这一步
        this.webServer = factory.getWebServer(getSelfInitializer());
        setServletParameterLimit(this.webServer);
    }
    initServerPort(servletContext);
}
```

时序要点：**Tomcat 启动早于单例 Bean 的实例化完成**（`finishBeanFactoryInitialization` 是第 12 步，refresh 的 onRefresh 之后才轮不到它——顺序是 onRefresh → registerBeans → finishRefresh；实例化单例在 finishBeanFactoryInitialization，早于 onRefresh 的 finishRefresh 部分。实践中要记的结论是：**端口已监听但业务 Bean 可能未就绪**，此时进来的请求会拿到 503 或报错）。

等等——准确顺序是：`finishBeanFactoryInitialization()`（实例化所有单例）发生在 `finishRefresh()` **之前**，而 `onRefresh()` 又在这两者之前。所以准确结论：**端口先于单例就绪开放**，Tomcat 线程在 Bean 全部初始化完成之前就可能接到请求。JVM 预热、依赖未 ready 的 NPE，根源都是这里。

## 二、Factory 的由来

自动配置里的 `ServletWebServerFactoryAutoConfiguration`：

```java
@Bean
@ConditionalOnClass({ Servlet.class, Tomcat.class, UpgradeProtocol.class })
@ConditionalOnMissingBean(value = ServletWebServerFactory.class,
                          search = SearchLevel.CURRENT)
public TomcatServletWebServerFactory tomcatServletWebServerFactory(...) { ... }
```

`@ConditionalOnMissingBean` 意味着：**你自定义一个 `TomcatServletWebServerFactory` Bean，Boot 就完全让路**——这是换容器（Jetty/Undertow）和深度定制的统一入口。

## 三、getWebServer 到 Tomcat 启动

```java
// TomcatServletWebServerFactory
public WebServer getWebServer(ServletContextInitializer... initializers) {
    Tomcat tomcat = new Tomcat();
    File baseDir = ...;                    // 临时目录
    prepareContext(tomcat.getHost(), initializers);  // 配置 Context/Engine/Host
    return getTomcatWebServer(tomcat);
}

// TomcatWebServer 构造器
public TomcatWebServer(Tomcat tomcat, boolean autoStart) {
    initialize();   // 加 Connector -> 设置端口 -> tomcat.start()
}
```

`tomcat.start()` 走 Tomcat 标准生命周期：`Engine → Host → Context → Wrapper`，Context 启动时执行 `ServletContextInitializer` 回调——**DispatcherServlet 和 Filter 就是在这里注册进 ServletContext 的**（`DispatcherServletRegistrationBean`、`FilterRegistrationBean` 本质是这条回调的载体）。

## 四、线程池与 Connector 配置落点

```yaml
server:
  port: 8080
  tomcat:
    threads:
      max: 400          # 工作线程上限（老版本叫 max-threads）
      min-spare: 40     # 核心空闲线程
    accept-count: 200   # 队列：accept 后等待处理的连接数
    max-connections: 8192  # NIO 最大连接数
    connection-timeout: 20s
```

对应源码 `TomcatConnectorCustomizer` 写入 Connector 属性。**容量模型要记牢：**

```text
连接进来 -> 超过 max-connections 的直接拒绝/进 accept-count 队列
         -> 工作线程 max 打满 -> 新连接排队 accept-count
         -> 还满 -> 拒绝（客户端表现为连接超时/重置）
```

压测时"RT 陡增但不报错"通常是线程池打满在排队；"Connection reset"才是真拒了。这两个曲线分别监控 `tomcat.threads.busy` 和 `tomcat.connections.current`（Micrometer 自带）。

## 五、定制的三个层级

### 1. 配置项（覆盖 90% 场景）

上面的 yaml 即可。

### 2. Customizer Bean（局部代码定制）

```java
@Bean
TomcatConnectorCustomizer keepAliveCustomizer() {
    return connector -> {
        connector.setProperty("keepAliveTimeout", "75000"); // > 上游 LB 空闲超时
        connector.setProperty("maxKeepAliveRequests", "1000");
    };
}
```

⚠️ `keepAliveTimeout` 必须大于 Nginx/SLB 的 keepalive 空闲时间，否则出现经典的 **偶发 502**：LB 复用了一个刚被 Tomcat 关闭的连接。

### 3. 替换 Factory（容器级重构）

```java
@Bean
public TomcatServletWebServerFactory tomcatFactory() {
    TomcatServletWebServerFactory f = new TomcatServletWebServerFactory();
    f.addConnectorCustomizers(connector -> {
        // 例如开启 HTTP/2、APR、线程池命名（便于 arthas 定位）
    });
    return f;
}
```

## 六、优雅停机

默认 kill -9 风格：容器收到信号立刻 stop，正在处理的请求被掐断。开启优雅停机：

```yaml
server:
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 30s
```

源码落点在 `WebServerGracefulShutdownLifecycle`：先让容器停止接收新请求（LB 摘除另需健康检查配合），等待在途请求完成，上限 `timeout-per-shutdown-phase`。**完整流程 = 注册中心反注册 → LB 摘除 → grace period → SIGTERM 触发 graceful shutdown**，少一环都会丢请求。

## 七、启动为什么慢

Boot 3.2 起内置启动分析：

```java
@Bean
public ApplicationStartup bufferizingApplicationStartup() {
    return new BufferingApplicationStartup(2048);  // 暴露 /actuator/startup
}
```

`curl /actuator/startup | jq` 能看到每个 StartupStep 耗时（`spring.boot.webserver.create` 就在其中）。常见元凶：

- Bean 过多且 `@PostConstruct` 里做重 IO（远程调用、全量缓存加载）
- 安全扫描/序列化框架冷启动
- DNS / 时钟等待（`java.security.egd=file:/dev/./urandom` 老问题）
- AOT 不适用的反射型自动配置（3.x 可试 `spring.aot.enabled` + native image）

## 八、小结

- 内嵌 Tomcat 在 `onRefresh()` 创建，**端口开放早于 Bean 全部就绪**，理解这个窗口期才能解释启动期的偶发异常。
- `@ConditionalOnMissingBean(ServletWebServerFactory)` 是换容器和深度定制的总闸门。
- 容量三参数：threads.max / max-connections / accept-count，监控 busy 与 current 两条曲线。
- keepAliveTimeout 要与 LB 对齐，否则收获随机 502。
- 优雅停机是 `server.shutdown=graceful`+摘除+超时的组合拳，不是单开一个配置。
- 下一篇收尾 Boot 系列：配置绑定 Binder 与 `@ConfigurationProperties` 的源码细节。
