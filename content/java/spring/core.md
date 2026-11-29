---
weight: 1
aliases: ["/posts/spring-core/"]
title: "Spring 核心：IoC、DI、AOP 与 Bean 生命周期"
date: 2026-11-29 10:00:00
description: "从容器视角讲透 Spring：IoC/DI 如何解决对象耦合，AOP 的代理机制，以及 Bean 从创建到销毁的完整生命周期。"
categories: [Java]
tags: [Spring, IoC, AOP, Bean生命周期]
---

## 一、IoC 与 DI：控制反转解决了什么问题

传统写法中，对象自己 `new` 依赖，导致**强耦合、难测试、难替换**：

```java
public class OrderService {
    private PaymentService pay = new AlipayService(); // 换支付方式要改代码
}
```

**IoC（Inversion of Control）** 把「创建和装配依赖」的控制权交给容器；**DI（Dependency Injection）** 是 IoC 的落地手段——容器把依赖注入进来。

```java
@Service
public class OrderService {
    private final PaymentService pay;

    public OrderService(PaymentService pay) { // 构造器注入，推荐
        this.pay = pay;
    }
}
```

### 三种注入方式对比

| 方式 | 优点 | 缺点 | 建议 |
|---|---|---|---|
| 构造器注入 | 依赖不可变、便于单测、杜绝 NPE | 依赖多时参数冗长 | **首选** |
| Setter 注入 | 可选依赖、可重配置 | 对象可能不完整 | 可选依赖 |
| 字段注入 `@Autowired` | 写法最简 | 无法 final、难测试、隐藏依赖 | 避免使用 |

### 容器如何找到 Bean：包扫描 + 元注解

`@ComponentScan` 扫描带 `@Component/@Service/@Repository/@Controller` 的类，注册为 **BeanDefinition**，再由 `BeanFactory` 实例化。`@Service` 等注解本质上都是 `@Component` 的派生（元注解），只是为了语义分层。

## 二、Bean 生命周期：从定义到销毁

```text
实例化 Instantiation
   ↓ 属性填充 Populate（依赖注入）
   ↓ Aware 回调（BeanNameAware / ApplicationContextAware…）
   ↓ BeanPostProcessor#postProcessBeforeInitialization
   ↓ 初始化 @PostConstruct → InitializingBean#afterPropertiesSet → initMethod
   ↓ BeanPostProcessor#postProcessAfterInitialization  ← AOP 代理在这里生成
   ↓ 就绪可用
   ↓ 销毁 @PreDestroy → DisposableBean#destroy → destroyMethod
```

三个高频考点：

1. **为什么 `@PostConstruct` 里注入的字段不为 null？** 因为属性填充在初始化回调之前。
2. **循环依赖怎么解决？** 三级缓存：`singletonObjects`（成品）→ `earlySingletonObjects`（半成品）→ `singletonFactories`（工厂）。A 创建中把工厂放进三级缓存，B 注入 A 时通过工厂拿早期引用。**构造器循环依赖无解**，只能改代码。
3. **`@Configuration` 的 proxyBeanMethods**：默认 true，方法间调用返回同一实例（Full 模式）；设为 false（Lite 模式）可省掉 CGLIB 代理，启动更快。

## 三、AOP：动态代理织入横切逻辑

AOP 把日志、事务、权限等「横切关注点」从业务代码剥离。核心概念：切面（Aspect）、通知（Advice）、切点（Pointcut）、连接点（JoinPoint）。

```java
@Aspect
@Component
public class TimeCostAspect {

    @Around("@annotation(com.demo.TrackTime)")
    public Object around(ProceedingJoinPoint pjp) throws Throwable {
        long start = System.currentTimeMillis();
        Object result = pjp.proceed();          // 调用目标方法
        log.info("{} 耗时 {}ms", pjp.getSignature(),
                 System.currentTimeMillis() - start);
        return result;
    }
}
```

### JDK 动态代理 vs CGLIB

| | JDK Proxy | CGLIB |
|---|---|---|
| 原理 | 实现接口，生成代理类 | 继承目标类，生成子类 |
| 要求 | 目标类必须有接口 | 类和方法不能是 final |
| Spring Boot 默认 | — | **默认用 CGLIB**（`proxyTargetClass=true`） |

### 经典坑：同类内部调用切面失效

```java
public void a() {
    this.b(); // this 不是代理对象，@Around/@Transactional 全部失效！
}
```

解决方案：注入自身代理、`AopContext.currentProxy()`、或拆分到不同类。**Spring 事务失效的大部分场景都是这个原因**。

## 四、事务的本质

`@Transactional` 就是 AOP 的一个应用：代理在方法开启前拿连接、设隔离级别，成功后 commit，遇到 **RuntimeException / Error** 才 rollback（受检异常默认不回滚，需 `rollbackFor = Exception.class`）。

事务失效六大场景：方法非 public、自调用、异常被 catch 吞掉、抛受检异常未配置 rollbackFor、Bean 未被容器管理、数据库引擎不支持（MyISAM）。

## 小结

- IoC 是思想，DI 是手段，BeanDefinition 是容器的「图纸」
- 生命周期记住「实例化 → 注入 → 初始化 → 代理 → 使用 → 销毁」骨架
- AOP = 代理模式 + 责任链；自调用失效是最高频的线上问题