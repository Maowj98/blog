---
weight: 1
aliases: ["/posts/spring-boot/"]
title: "Spring Boot 精髓：自动装配、Starter 与内嵌容器"
date: 2026-11-29 10:10:00
description: "讲清 Spring Boot 如何让 Spring「开箱即用」：@SpringBootApplication 拆解、自动装配原理、条件注解、Starter 定制与启动流程。"
categories: [Java]
tags: [SpringBoot, 自动装配, Starter]
---

## 一、一个注解顶一套 XML：@SpringBootApplication 拆解

```java
@SpringBootConfiguration  // 本质是 @Configuration，声明这是配置类
@EnableAutoConfiguration  // ★ 开启自动装配
@ComponentScan            // 扫描当前包及子包的组件
public class DemoApplication {
    public static void main(String[] args) {
        SpringApplication.run(DemoApplication.class, args);
    }
}
```

Spring Boot 的理念是 **约定优于配置**：引入 `spring-boot-starter-web`，Tomcat、Spring MVC、Jackson 全部就位，一行 XML 都不用写。

## 二、自动装配原理（面试必考）

`@EnableAutoConfiguration` → `@Import(AutoConfigurationImportSelector.class)`，流程：

1. 从 **`META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`**（Boot 3.x；2.x 是 `spring.factories`）加载所有候选自动配置类
2. 经过 `AutoConfigurationImportFilter` 过滤，剔除不满足条件的
3. 剩下的配置类按 `@Conditional` 系列注解逐个判定，**满足才生效**
4. 生效的配置类向容器注册 Bean

一句话：**「全量扫描候选 → 条件过滤 → 按需装配」**。

### 常用条件注解

| 注解 | 生效条件 |
|---|---|
| `@ConditionalOnClass` | classpath 存在某个类（如检测 Tomcat） |
| `@ConditionalOnMissingBean` | 容器没有该 Bean 时装配（**用户配置优先的关键**） |
| `@ConditionalOnProperty` | 配置项匹配，如 `spring.data.redis.enabled=true` |
| `@ConditionalOnWebApplication` | 是 Web 应用 |

`@ConditionalOnMissingBean` 实现了「**用户没配就用默认，用户配了就让位**」——这就是 Boot 可覆盖默认值的原因。

## 三、启动流程：SpringApplication.run 做了什么

```text
new SpringApplication(primarySource)
  ├─ 读取 spring.factories 的 ApplicationContextInitializer / ApplicationListener
  ├─ 推断应用类型（SERVLET / REACTIVE / NONE）
  └─ 收集主类
run(args)
  ├─ 发布 starting 事件，执行 Initializers
  ├─ 创建 Environment（加载 application.yml、命令行、环境变量，注意优先级）
  ├─ createApplicationContext()
  ├─ refreshContext()  ★ 容器刷新的 12 步（BeanFactory 准备→BeanPostProcessor 注册→
  │     实例化单例→注册监听器……），Spring 底层知识全在这里
  ├─ 执行 Runner（ApplicationRunner 先、CommandLineRunner 后）
  └─ 发布 started / ready 事件
```

**想在启动后做初始化**（预热缓存、注册节点）就实现 `CommandLineRunner`；**想在容器刷新前干预**就用 `ApplicationContextInitializer`。

## 四、配置体系

### 加载优先级（从高到低）

命令行参数 `--server.port=9090` → 环境变量 → `application-{profile}.yml` → `application.yml` → `@PropertySource` → 默认值

### 类型安全绑定：@ConfigurationProperties

```java
@Component
@ConfigurationProperties(prefix = "app.upload")
@Validated
public class UploadProperties {
    @NotNull private String dir;
    private long maxSizeMb = 10;   // 带默认值
    // getter/setter 必需
}
```

```yaml
app:
  upload:
    dir: /data/uploads
    max-size-mb: 100
```

比 `@Value` 强的地方：**批量绑定、松散匹配（max-size-mb = maxSizeMb）、支持校验、支持 IDE 提示**（配合 `spring-boot-configuration-processor`）。

## 五、Starter：Boot 生态的扩展方式

Starter = **自动配置类 + 依赖聚合 + imports 注册文件** 三件套。写一个自定义 Starter 的步骤：

1. 建模块 `xx-spring-boot-starter`，pom 里聚合业务依赖
2. 写 `XxxProperties`（配置项）+ `XxxAutoConfiguration`（`@ConditionalOnMissingBean` 装配 Bean）
3. 在 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports` 里写上自动配置类全名
4. 使用方 `@EnableConfigurationProperties` 自动生效，无需扫描

公司中间件（OSS 客户端、链路追踪、幂等组件）都应该做成 Starter 统一分发。

## 六、内嵌容器与 Actuator

- **内嵌 Tomcat/Undertop/Jetty**：Boot 把容器做成 Bean，`refreshContext` 时启动。换 Undertop 只改依赖 + 排除 Tomcat；调线程池改 `server.tomcat.threads.*`
- **Actuator**：`/actuator/health`（探活，K8s 就绪探针直接用）、`/metrics`（接 Prometheus）、`/env`。生产环境务必**只暴露必要端点并加鉴权**，`/env` 泄配置是经典事故

## 小结

- Boot 不是新框架，是 Spring 的「装配自动化 + 依赖标准化」
- 自动装配 = imports 文件 + `@Conditional` 判定 + 用户配置优先
- 排错思路：启动加 `--debug` 打印条件评估报告，一眼看出哪个配置类为何没生效