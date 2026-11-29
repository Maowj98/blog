---
weight: 2
aliases: ["/posts/spring-boot-run-source/"]
title: "Spring Boot 源码解析（一）：SpringApplication.run 启动全流程"
date: 2026-11-29 14:00:00
description: "逐行拆解 SpringApplication.run：从构造器的 4 件事，到 run 方法中监听器、Environment、ApplicationContext、Runner 的执行顺序，搞清启动期所有扩展点。"
categories: [Java]
tags: [SpringBoot, 源码解析, 启动流程]
---

## 一、整体脉络

Spring Boot 一切从这一行开始：

```java
ConfigurableApplicationContext ctx = new SpringApplication(DemoApp.class).run(args);
```

它分成两个阶段：**构造器准备阶段**和 **run 运行阶段**。构造器决定"用什么方式启动"，run 决定"按什么顺序启动"。

```text
new SpringApplication()
 ├─ 1. 推断应用类型（SERVLET / REACTIVE / NONE）
 ├─ 2. 加载 ApplicationContextInitializer（spring.factories / AutoConfiguration.imports）
 ├─ 3. 加载 ApplicationListener
 └─ 4. 推断主配置类（@SpringBootApplication 所在类）

run(args)
 ├─ 1. 启动计时器 + Banner
 ├─ 2. 创建 Environment（读取配置的第一步）
 ├─ 3. createContext() 创建容器（还未刷新）
 ├─ 4. prepareContext()：注册主配置类、执行 Initializer
 ├─ 5. refreshContext()：★ 真正的容器刷新（Spring 主战场）
 ├─ 6. afterRefresh()：空钩子
 ├─ 7. stop()：计时结束，发布 ApplicationStartedEvent
 └─ 8. 执行 runners()：ApplicationRunner → CommandLineRunner
```

## 二、构造器里的关键源码

```java
public SpringApplication(ResourceLoader resourceLoader, Class<?>... primarySources) {
    this.resourceLoader = resourceLoader;
    this.primarySources = new LinkedHashSet<>(Arrays.asList(primarySources));
    // 靠 classpath 里是否存在 DispatcherHandler / GenericWebApplicationContext 判定
    this.webApplicationType = WebApplicationType.deduceFromClasspath();
    setInitializers((Collection) getSpringFactoriesInstances(ApplicationContextInitializer.class));
    setListeners((Collection) getSpringFactoriesInstances(ApplicationListener.class));
    this.mainClass = this.primarySources.iterator().next();
}
```

**要点：**

- `deduceFromClasspath()`：只要 classpath 有 `javax.servlet.Servlet` + `DispatcherServlet` 就判定为 SERVLET 应用——这就是"引入 spring-boot-starter-web 就会起 Web 服务"的第一层原因。
- Initializer 和 Listener 来自 SPI 机制（旧版 `spring.factories`，3.x 起部分迁移到 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`），**这是 Boot 所有"无侵入扩展"的地基**。

## 三、run 方法逐段解析

### 1. SpringApplicationRunListeners：事件广播器

```java
SpringApplicationRunListeners listeners = getRunListeners(args);
listeners.starting();   // ApplicationStartingEvent
```

它不直接发事件，而是聚合所有 `SpringApplicationRunListener`（默认 `EventPublishingRunListener`），把启动的每个节点翻译成事件广播出去。**做启动埋点、监控、灰度标记的，基本都是在这层注册 Listener。**

### 2. Environment 准备

```java
ConfigurableEnvironment environment = prepareEnvironment(listeners, applicationArguments);
```

`ConfigDataEnvironmentPostProcessor`（3.x，替代旧 ConfigFileApplicationListener）在这一步解析：

- `application.properties/yml` 及其 profile 变体
- `spring.config.import`、`spring.config.activate.on-profile`
- 命令行参数、JVM 系统属性、环境变量

优先级从高到低：**命令行 > JVM 参数 > 环境变量 > profile 配置文件 > 默认配置文件**。排障时"配置为什么没生效"，九成是栽在这个覆盖顺序上。

### 3. createContext 与 prepareContext

```java
context = createApplicationContext();  // SERVLET -> AnnotationConfigServletWebServerApplicationContext
prepareContext(context, environment, ..., bootstrapContext);
```

prepareContext 里最重要的动作：

```java
// 把主配置类作为 BeanDefinition 源注册，但此时不解析
this.beanNameGenerator.generateBeanName(candidate, this.environment);
registerBean(context, this.mainClass);
applyInitializers(context);           // 执行所有 ApplicationContextInitializer
listeners.contextPrepared(context);
```

`DelegatingApplicationContextInitializer` 会读取 `context.initializer.classes` 配置项——**这是不打包就能注入自定义启动逻辑的后门**。

### 4. refreshContext：交给 Spring 主框架

```java
refreshContext(context);
```

内部就是 `AbstractApplicationContext.refresh()` 的 12 步（详见《Spring 源码解析（一）》）。对 Boot 而言要额外知道的是：`onRefresh()` 步骤里，`ServletWebServerApplicationContext` 调用了 `createWebServer()`——**内嵌 Tomcat 就是在容器刷新的第 10 步被创建并启动的**，此时 Bean 还没全部实例化，端口已经能接收请求，后续请求若打到未就绪的 Bean 会 503，这正是"启动预热"要解决的问题。

### 5. runners 收尾

```java
callRunners(context, applicationArguments);
```

`ApplicationRunner`（参数被解析成 `ApplicationArguments`）和 `CommandLineRunner`（原始 String[]）按 `@Order` 执行，全部完成才发布 `ApplicationReadyEvent`。**做缓存预热、注册中心上线摘除，应监听 ApplicationReadyEvent，而不是在 Runner 里阻塞。**

## 四、启动事件时间轴（面试高频）

```text
ApplicationStartingEvent        run 第一步
ApplicationEnvironmentPreparedEvent  Environment 就绪
ApplicationContextInitializedEvent  Initializer 执行完
ApplicationPreparedEvent        refresh 之前
ContextRefreshedEvent           容器刷新完成（Spring 原生事件）
ApplicationStartedEvent         stop 计时后
ApplicationReadyEvent           Runner 执行完，真正可服务
ApplicationFailedEvent          任一步异常
```

两个易错点：

1. **监听 `ApplicationPreparedEvent` 时容器还没 refresh**，拿不到任何 Bean；要拿 Bean 至少等 `ContextRefreshedEvent`。
2. Listener 想收到早期事件（Starting/EnvironmentPrepared），`@Component` 注册来不及——必须走 `spring.factories` 或 `run.addListeners()`，因为那时容器还不存在。

## 五、实战：三种自定义启动逻辑的选型

| 需求 | 挂点 | 注册方式 |
|---|---|---|
| refresh 前修改 BeanFactory/Environment | `ApplicationContextInitializer` | spring.factories |
| 启动早期埋点、输出诊断信息 | `ApplicationListener` | spring.factories / `@Component`（仅后期事件） |
| 容器就绪后加载缓存、注册任务 | `ApplicationRunner` / `ApplicationReadyEvent` | `@Component` |

## 六、小结

- 构造器 4 件事：判类型、加载 Initializer、加载 Listener、定主类。
- run 的主线：Environment → Context → refresh → Runner，事件沿路广播。
- 内嵌容器的启动时机在 refresh 的 `onRefresh()`，比单例 Bean 实例化**更早**。
- 所有"无侵入"扩展点本质都是 SPI + 事件监听，理解了这一点，后面的自动装配就是同一套思想的延伸。
