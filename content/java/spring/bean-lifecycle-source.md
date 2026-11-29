---
weight: 3
aliases: ["/posts/spring-bean-lifecycle-source/"]
title: "Spring 源码解析（二）：Bean 生命周期三部曲与扩展点全景"
date: 2026-11-29 14:36:00
description: "深入 doCreateBean：实例化策略、SmartInstantiationAwareBeanPostProcessor 的属性填充、Aware 回调、BPP 前后置、@PostConstruct 与 InitializingBean 的执行顺序，附扩展点选型表。"
categories: [Java]
tags: [Spring, 源码解析, Bean生命周期]
---

## 一、doCreateBean 骨架

上一篇的 `getBean()` 落在这里：

```java
// AbstractAutowireCapableBeanFactory
protected Object doCreateBean(String beanName, RootBeanDefinition mbd, Object[] args) {
    BeanWrapper instanceWrapper = createBeanInstance(beanName, mbd, args);   // ① 实例化
    boolean earlySingletonExposure = (mbd.isSingleton() && this.allowCircularReferences
            && isSingletonCurrentlyInCreation(beanName));
    if (earlySingletonExposure) {
        // ② 提前暴露"半成品"工厂 —— 三级缓存写入
        addSingletonFactory(beanName, () -> getEarlyBeanReference(beanName, mbd, bean));
    }
    populateBean(beanName, mbd, instanceWrapper);                            // ③ 属性填充
    exposedObject = initializeBean(beanName, exposedObject, mbd);            // ④ 初始化
    ...
}
```

顺序即答案：**实例化 →（提前暴露）→ 属性填充 → 初始化**。三级缓存的存在就是为了在②到④之间给循环依赖留一个"可提前代理"的窗口。

## 二、① 实例化：createBeanInstance

```text
1. 工厂方法（FactoryBean / @Bean）→ instantiateUsingFactoryMethod
2. 构造器注入 → autowireConstructor
   └─ ConstructorResolver 按参数匹配 + @Autowired(required) 选择最优构造器
3. 兜底无参构造 → instantiateBean
   └─ 先InstantiationAwareBeanPostAdapter（@Transactional 类缓存构造器时用）
```

现代 Spring（4.3+）**单构造器类不需要 @Autowired**：构造器注入自动识别。推荐永远用构造器注入——依赖显式、final 可变证、测试好写。

## 三、③ 属性填充：populateBean

```java
// InstantiationAwareBeanPostProcessor 的两把钥匙
for (BeanPostProcessor bp : getBeanPostProcessors()) {
    if (bp instanceof InstantiationAwareBeanPostProcessor) {
        // (a) postProcessAfterInstantiation：返回 false 可跳过后续填充（如 Jackson 定制）
        // (b) postProcessPropertyValues：★ AutowiredAnnotationBeanPostProcessor 在此
        //     完成 @Autowired/@Value 的元数据解析和依赖解析注入
        // (c) postProcessPropertyValues 的 PropertyValues 可被修改（@Resource JSR-250 在此）
    }
}
applyPropertyValues(...);  // 最后把 PropertyValues 真正写进 BeanWrapper
```

要点：`@Autowired` 的注入时机是**实例化之后、初始化之前**，所以 `@PostConstruct` 里用注入的依赖是安全的；但**构造器里不行**（那时还没填充）。

## 四、④ 初始化：initializeBean 的精确顺序

```java
protected Object initializeBean(String beanName, Object bean, ...) {
    invokeAwareMethods(beanName, bean);            // 1 BeanName/BeanFactory/ApplicationContext Aware
    wrapped = applyBeanPostProcessorsBeforeInitialization(bean, beanName);  // 2 BPP-before
    invokeInitMethods(beanName, wrapped, mbd);     // 3 init-method
    wrapped = applyBeanPostProcessorsAfterInitialization(wrapped, beanName);// 4 BPP-after
}
```

展开后的完整时间线（面试标准答案）：

```text
构造器 → Aware 接口回调 → @PostConstruct
      → InitializingBean.afterPropertiesSet()
      → 自定义 init-method
      → BeanPostProcessor.postProcessAfterInitialization  ← AOP 代理在这里生成
```

两个高频误解：

1. `@PostConstruct` 早于 `afterPropertiesSet`，源码在 `invokeInitMethods` 里先 `invokeAwareInterfaces`，而 `@PostConstruct` 其实由 `CommonAnnotationBeanPostProcessor`（一个 BPP）在**步骤 2（before）里触发**——所以精确顺序是 Aware 之后、InitializingBean 之前，与上面结论一致。
2. **AOP 代理默认在步骤 4 生成**（`AnnotationAwareAspectJAutoProxyCreator` 是 BPP）。但循环依赖场景下会提前到②的 `getEarlyBeanReference` 里做——两处是同一个代理创建器的不同入口。

## 五、销毁阶段

```text
@PreDestroy → DisposableBean.destroy() → 自定义 destroy-method
```

`ConfigurableApplicationContext.registerShutdownHook()`（Boot 自动做）让 JVM 退出前走这条链——**MQ 消费者、线程池的优雅关闭应挂在这里**（或者更推荐 SmartLifecycle.stop）。

## 六、扩展点全景选型表

| 扩展点 | 作用域 | 时机 | 典型用途 |
|---|---|---|---|
| `BeanFactoryPostProcessor` | 容器 | Bean 实例化前 | 修改 BeanDefinition 元数据 |
| `BeanPostProcessor` | 所有 Bean | 每个 Bean 初始化前后 | AOP、@Autowired、各类注解驱动 |
| `InstantiationAwareBPP` | 所有 Bean | 实例化前后 | 注入元数据解析 |
| `Aware` 系列 | 单个 Bean | 属性填充前 | 拿容器设施 |
| `@PostConstruct` | 单个 Bean | 依赖就绪后 | 本 Bean 预热 |
| `InitializingBean` | 单个 Bean | 同上（顺序更后） | 同上，框架代码用 |
| `SmartInitializingSingleton` | 单个 Bean | **所有**单例就绪后 | 依赖全局状态的初始化 |
| `SmartLifecycle` | 容器组件 | refresh 末/start 阶段 | MQ、调度器启停 |
| `ApplicationRunner`（Boot） | 应用 | 容器就绪后 | 业务级启动任务 |

选型口诀：**影响别人 → 容器级(BFPP/BPP)；影响自己 → Bean 级；影响全局时序 → 生命周期级。**

## 七、一个验证顺序的实验

```java
@Component
public class LifecycleProbe implements BeanNameAware, BeanFactoryAware,
        ApplicationContextAware, InitializingBean, DisposableBean {

    public LifecycleProbe()                  { System.out.println("1 构造"); }
    @Override public void setBeanName(String n)        { System.out.println("2 BeanNameAware"); }
    @Override public void setBeanFactory(BeanFactory f){ System.out.println("3 BeanFactoryAware"); }
    @Override public void setApplicationContext(ApplicationContext c){ System.out.println("4 ACAware"); }
    @PostConstruct public void pc()          { System.out.println("5 @PostConstruct"); }
    @Override public void afterPropertiesSet()          { System.out.println("6 afterPropertiesSet"); }
    @PreDestroy public void pd()             { System.out.println("7 @PreDestroy"); }
}
```

输出 1→4 顺序固定，与本篇时间线一致。注意 `BeanFactoryPostProcessor` 里**不要** @Autowired 任何业务 Bean——会导致该 Bean 在容器"元编程阶段"被提前创建，错过 BPP 增强，经典事故（典型症状：某个 @Transactional 类事务失效）。

## 八、小结

- doCreateBean 四步：实例化 → 缓存暴露 → 填充 → 初始化；三级缓存的写入点在第一步之后。
- @Autowired 在填充阶段由 `AutowiredAnnotationBeanPostProcessor` 解析注入；AOP 代理默认在初始化的最后一个 BPP-after 生成。
- 扩展点选择决定"你改的是容器、Bean、还是时序"。
- 下一篇用这些机制解释三级缓存为什么是"三"级而不是"两"级。
