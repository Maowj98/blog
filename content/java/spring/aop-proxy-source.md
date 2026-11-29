---
weight: 5
aliases: ["/posts/spring-aop-proxy-source/"]
title: "Spring 源码解析（四）：AOP 代理的创建与方法拦截链路"
date: 2026-11-29 14:48:00
description: "从 AnnotationAwareAspectJAutoProxyCreator 的 wrapIfNecessary 到 CGLIB/JDK 动态代理的选择逻辑，再到 ReflectiveMethodInvocation 的拦截器链执行，讲清 AOP 的实现本体与失效根因。"
categories: [Java]
tags: [Spring, 源码解析, AOP, 动态代理]
---

## 一、代理创建的入口

AOP 落地全靠一个 BPP：`AnnotationAwareAspectJAutoProxyCreator`（`@EnableAspectJAutoProxy` 注册）。它挂在生命周期两个入口：

```java
// 入口 1：标准路径（初始化之后）
public Object postProcessAfterInitialization(Object bean, String beanName) {
    if (earlyProxyReferences.remove(cacheKey) != bean) {
        return wrapIfNecessary(bean, beanName, cacheKey);   // ★ 决策 + 创建代理
    }
    return bean;   // 提前代理过就不再处理
}

// 入口 2：循环依赖提前暴露路径
public Object getEarlyBeanReference(Object bean, String beanName) {
    earlyProxyReferences.put(cacheKey, bean);
    return wrapIfNecessary(bean, beanName, cacheKey);
}
```

两个入口共用 `wrapIfNecessary`——上一篇结尾说的"殊途同归"就是这里。

## 二、wrapIfNecessary 的决策逻辑

```java
protected Object wrapIfNecessary(Object bean, String beanName, Object cacheKey) {
    if (isInfrastructureClass(bean.getClass()) || shouldSkip(bean.getClass(), beanName)) {
        return bean;   // Advice/Pointcut/基础设施类本身不代理
    }
    // 匹配所有 AspectJ 切面 + 其他 Advisor
    Object[] specificInterceptors = getAdvicesAndAdvisorsForBean(bean.getClass(), beanName, null);
    if (specificInterceptors != DO_NOT_PROXY) {
       创建代理:  proxyFactory.addAdvisors(...) -> 按 targetClass 选 JDK/CGLIB
        return createProxy(...);
    }
    return bean;   // 没有任何切面匹配，不代理
}
```

### JDK 还是 CGLIB？

```java
// DefaultAopProxyFactory#createAopProxy
if (config.isOptimize() || config.isProxyTargetClass() || hasNoUserSuppliedProxyInterfaces(config)) {
    if (!targetClass.isInterface() && Proxy.isProxyClass(targetClass)) {
        return new ObjenesisCglibAopProxy(config);   // CGLIB
    }
    return new JdkDynamicAopProxy(config);           // 接口代理
}
return new JdkDynamicAopProxy(config);
```

- Boot 2.x 起 `spring.aop.proxy-target-class` 默认 true：**一切走 CGLIB**，就是为了 `@Autowired 实现类` 这种注入不炸。
- CGLIB 代理的类不能 final、方法不能 private/static/final——拦截不上的场景源码会静默放行。

## 三、调用时的拦截器链

代理方法被调用时进入 `ReflectiveMethodInvocation#proceed()`，责任链核心：

```java
public Object proceed() throws Throwable {
    if (this.currentInterceptorIndex == this.interceptorsAndDynamicMethodMatchers.size() - 1) {
        return invokeJoinpoint();     // 链走完，反射调目标方法
    }
    Object it = this.interceptorsAndDynamicMethodMatchers.get(++this.currentInterceptorIndex);
    // 动态切点（如 within 表达式）每次调用再匹配一次
    if (it instanceof InterceptorAndDynamicMethodMatcher) { ... }
    return ((MethodInterceptor) it).invoke(this);   // ★ 把自己传下去，形成递归
}
```

一个方法调用上挂的典型拦截器顺序：

```text
ExposeInvocationInterceptor
→ [AspectJ @Around]       ← 你的 @Around 在这
→ [AspectJ @Before]
→ TransactionInterceptor  ← 如果目标同时有 @Transactional
→ [AspectJ @After/@AfterReturning]
→ 目标方法
```

**顺序 = Advisor 的 order，order 小的在外层**。事务切面默认 order 是 `Ordered.LOWEST_PRECEDENCE`（最大值，最内层）——**你的自定义切面默认在事务外层**。典型推演：重试切面要包在事务外面（每次重试都能开一个全新事务），所以 Retry Advisor 的 order 必须小于事务的 order；反过来若想让某切面在事务提交后才执行，则让它比事务更内层（order 更大，实践中一般改用 TransactionSynchronization 钩子）。

## 四、@Around 的实现长什么样

```java
public class AroundAdviceInterceptor implements MethodInterceptor {
    public Object invoke(MethodInvocation invocation) throws Throwable {
        AroundAdvice advice = ...;
        ProceedingJoinPointImpl pjp = new ProceedingJoinPointImpl(invocation);
        return advice.getValue(pjp);   // 你的代码；pjp.proceed() 内部再调 invocation.proceed()
    }
}
```

`pjp.proceed()` 递归推进同一个 `ReflectiveMethodInvocation`——所以 **proceed 调多次会重复执行后续链**（幂等陷阱），不 proceed 则目标方法与内层 Advice 全不执行（事务直接没开）。

## 五、失效场景的源码级解释

| 场景 | 根因 |
|---|---|
| 同类方法自调用 `this.method()` | 调用没经过代理对象；`invocation.getThis()` 是 target，绕过了整条拦截器链 |
| private/final/static 方法 | CGLIB 无法覆写；JDK 代理只认接口方法 |
| 非容器管理的对象（new 出来的） | 没人给它创建代理 |
| 接口默认方法（JDK 代理） | 调用被转发到 target 实例，拦截器链照常走，但部分 Advice 语义有差异 |
| @Transactional + 代理正常但校验失效 | AOP 与参数校验是两个 BPP，顺序问题需 `@Order` 协调 |

**同类调用自救三件套**：注入自身（`@Lazy @Autowired Self self`）、`AopContext.currentProxy()`（需 `exposeProxy=true`，脏）、拆类（最优）。

## 六、性能真相

- 代理创建是**一次性**成本（启动期）；调用期开销 ≈ 反射 + 拦截器链遍历，纳秒级，业务里几乎不可见。
- 真正的性能杀手是 `@Around` 里做序列化拷贝参数、SpEL 每次现解析这类操作——动态切点 `@annotation(...)` 每次调用都要匹配，热点方法可用 `within` 静态切点收窄。

## 七、小结

- AOP 本体 = BPP 决定"要不要代理"（wrapIfNecessary）+ 拦截器链决定"调用时干什么"（proceed 递归）。
- Boot 默认 CGLIB；final 方法/类是静默失效重灾区。
- 自调用失效的本质是"没经过代理对象"，解法按拆类 > 自注入 > currentProxy 排序。
- 切面与事务共存时用 order 控制内外层，重试放事务外。
- 下一篇收束 Spring 系列：@Transactional 的事务管理器与传播行为源码。
