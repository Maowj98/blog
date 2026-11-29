---
weight: 2
aliases: ["/posts/spring-refresh-source/"]
title: "Spring 源码解析（一）：IoC 容器启动与 refresh() 十二步"
date: 2026-11-29 14:30:00
description: "以 AbstractApplicationContext.refresh() 为主线，拆解容器从资源加载、BeanDefinition 注册、BFPP/BPP 注册，到实例化单例的完整启动骨架。"
categories: [Java]
tags: [Spring, 源码解析, IoC, refresh]
---

## 一、refresh() 是理解 Spring 的总纲

不管 XML、注解还是 Boot，容器启动最终都汇入这个方法：

```java
// AbstractApplicationContext
public void refresh() throws BeansException {
    synchronized (this.startupShutdownMonitor) {
        prepareRefresh();                                   // 1 环境准备
        ConfigurableListableBeanFactory beanFactory =
            obtainFreshBeanFactory();                       // 2 创建 BF + 加载 BD
        prepareBeanFactory(beanFactory);                    // 3 BF 标准化配置
        postProcessBeanFactory(beanFactory);                // 4 子容器钩子
        invokeBeanFactoryPostProcessors(beanFactory);       // 5 ★ BFPP
        registerBeanPostProcessors(beanFactory);            // 6 ★ BPP
        initMessageSource();                                // 7 国际化
        initApplicationEventMulticaster();                  // 8 事件广播器
        onRefresh();                                        // 9 模板钩子(Boot起Tomcat处)
        registerListeners();                                // 10 监听器
        finishBeanFactoryInitialization(beanFactory);       // 11 ★ 实例化单例
        finishRefresh();                                    // 12 发布 ContextRefreshed
    }
}
```

面试时能按这个顺序讲下来并标出三个 ★，就已经超过大多数人。下面逐步拆。

## 二、步骤 1~3：骨架搭建

- **prepareRefresh()**：记录启动时间、状态置 active、`initPropertySources()` 校验必需属性（`checkRequiredProperties` 在这里做 fail-fast）。
- **obtainFreshBeanFactory()**：`DefaultListableBeanFactory` 诞生。XML 方式此时解析 `<bean>`；注解方式只是建了空工厂，**扫描在步骤 5 的 `ConfigurationClassPostProcessor` 里才发生**。
- **prepareBeanFactory()**：注册类加载器、SpEL 解析器，关键的两个内置：

```java
beanFactory.addEmbeddedValueResolver(strVal -> getEnvironment().resolvePlaceholders(strVal));
beanFactory.registerResolvableDependency(BeanFactory.class, beanFactory);
// 环境相关
beanFactory.addConfigurable(ApplicationContext.class, this);
```

这解释了为什么 `@Autowired Environment env` 能注入——**内置依赖是在这里注册的**。

## 三、步骤 5：invokeBeanFactoryPostProcessors —— 容器的"元编程"阶段

执行顺序严格：

```text
1. 实现 PriorityOrdered 的 BFPP     （ConfigurationClassPostProcessor 在这里）
2. 实现 Ordered 的 BFPP             （PropertySourcesPlaceholderConfigurer）
3. 无序 BFPP
4. 反复检查：BFPP 执行中若新注册了 BFPP，继续执行直到没有新的
```

`ConfigurationClassPostProcessor` 是注解体系的心脏，它解析 `@Configuration/@ComponentScan/@Import/@ImportResource` 和 `@Bean` 方法，把配置类翻译成 BeanDefinition。识别 ConfigurationClass 靠 `ConfigurationClassParser`，`@Import` 的三种形态处理逻辑：

| @Import 内容 | 处理 |
|---|---|
| 普通类 | 直接注册为 BeanDefinition |
| `ImportSelector` | 调 `selectImports()` 拿类名再注册（自动装配入口！） |
| `ImportBeanDefinitionRegistrar` | 把控制权交给你，手动 registerBeanDefinition |

**Boot 的自动装配（EnableAutoConfiguration）就是第二行的 ImportSelector 实现**——两个系列在这里打通。

## 四、步骤 6：registerBeanPostProcessors —— 只是"注册"，不是"执行"

```java
// 按 PriorityOrdered -> Ordered -> 无序 -> 移除类 排序后 addBeanPostProcessor
```

此处只是把 BPP 收集进 `beanFactory.beanPostProcessors` 列表，等待步骤 11 每个 Bean 创建时穿过它。**"注册时机"先于"任何业务 Bean 实例化"，这是 AOP 能代理所有单例的前提**——如果 BPP 晚于 Bean 注册，就会出现"部分 Bean 没被代理"的诡异现象。

## 五、步骤 11：finishBeanFactoryInitialization —— 主战场

```java
// DefaultListableBeanFactory
public void preInstantiateSingletons() {
    List<String> beanNames = new ArrayList<>(this.beanDefinitionNames);
    for (String beanName : beanNames) {
        RootBeanDefinition bd = getMergedLocalBeanDefinition(beanName);
        if (!bd.isAbstract() && bd.isSingleton() && !bd.isLazyInit()) {
            // FactoryBean 特殊对待：getBean 后还要调 getObject()
            getBean(beanName);
        }
    }
    // 触发 SmartInitializingSingleton.afterSingletonsInstantiated()
}
```

每个 `getBean()` 走进 `doGetBean → createBean → AbstractAutowireCapableBeanFactory.doCreateBean`，展开成 Bean 生命周期三部曲（实例化→属性填充→初始化），这是第二篇的主题。

两个细节：

1. **单例默认饿汉**，全部预实例化——这就是 Spring"启动慢但运行稳"的代价；`spring.main.lazy-initialization=true`（Boot）可翻转。
2. `SmartInitializingSingleton` 回调在**所有单例就绪后**执行，`@EventListener` 方法就是靠 `EventListenerMethodProcessor` 在这一步注册成监听器的。

## 六、步骤 12：finishRefresh

```java
initLifecycleProcessor().onRefresh();   // 启动 SmartLifecycle（Boot 的 WebServerStartStopLifecycle 在这）
publishEvent(new ContextRefreshedEvent(this));
LiveBeansView.registerApplicationContext(this);  // JMX
```

`SmartLifecycle` 是"容器级组件"的启停协议（MQ 消费者、定时调度器应实现它而不是 Runner），`phase` 值控制启停顺序，第二篇末尾会对比它与生命周期回调的选型。

## 七、失败路径同样重要

```java
catch (BeansException ex) {
    destroyBeans();        // 已创建的单例全部销毁
    cancelRefresh(ex);
    throw ex;
}
```

一个 Bean 创建失败 → 整个容器回滚销毁。**Spring 的启动是原子的**，这保证了生产上"起不来就是起不来"，不会出现半残服务（半残是代码自己 catch 掉异常造成的）。

## 八、小结

- refresh 十二步 = 工厂搭建(1-3) + 元编程(5-6) + 业务装配(7-10) + 实例化(11) + 收尾(12)。
- 三个 ★：BFPP（容器还能改自己）、BPP 注册（给所有 Bean 装拦截链）、单例实例化（真正造对象）。
- ConfigurationClassPostProcessor 是注解 Spring 与 Boot 自动装配的共同入口。
- 下一篇进入 doCreateBean 内部：三级缓存如何穿插在 Bean 创建的每一个环节。
