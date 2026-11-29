---
weight: 4
aliases: ["/posts/spring-circular-dependency-source/"]
title: "Spring 源码解析（三）：循环依赖与三级缓存的必然性"
date: 2026-11-29 14:42:00
description: "从源码角度推导为什么需要三级缓存：singletonObjects / earlySingletonObjects / singletonFactories 各自职责，getEarlyBeanReference 与 AOP 的关系，以及三级缓存解决不了的三类循环依赖。"
categories: [Java]
tags: [Spring, 源码解析, 循环依赖, 三级缓存]
---

## 一、问题定义

```java
@Service class A { @Autowired B b; }
@Service class B { @Autowired A a; }
```

实例化 A 需要 B，实例化 B 又需要 A——按正常流程会无限递归。Spring 的解法：**允许注入"半成品"引用**。

## 二、getBean 的查找顺序

```java
// DefaultSingletonBeanRegistry
protected Object getSingleton(String beanName, boolean allowEarlyReference) {
    Object obj = this.singletonObjects.get(beanName);              // L1 成品
    if (obj == null && isSingletonCurrentlyInCreation(beanName)) {
        synchronized (this.singletonObjects) {
            obj = this.earlySingletonObjects.get(beanName);        // L2 半成品（已代理）
            if (obj == null && allowEarlyReference) {
                ObjectFactory<?> f = this.singletonFactories.get(beanName); // L3 半成品工厂
                if (f != null) {
                    obj = f.getObject();
                    this.earlySingletonObjects.put(beanName, obj);
                    this.singletonFactories.remove(beanName);      // L3 -> L2 晋升
                }
            }
        }
    }
    return obj;
}
```

| 缓存 | 存什么 | 作用 |
|---|---|---|
| `singletonObjects` | 完整 Bean | 成品仓库 |
| `earlySingletonObjects` | 提前暴露的引用（可能是代理） | 半成品仓库，保证 A 拿到的和最终容器里是**同一个引用** |
| `singletonFactories` | `() -> getEarlyBeanReference(...)` | 延迟决定"暴露原对象还是代理" |

## 三、A 依赖 B 的完整推演

```text
1 getBean(A) → doCreateBean(A)
2   A 实例化（构造完成，属性全空）
3   addSingletonFactory(A, () -> getEarlyBeanReference(A))   ← 写 L3
4   populateBean(A)：发现需要 B → getBean(B)
5     B 实例化 → 写 L3 → populateBean(B)：需要 A → getBean(A)
6       L1 无、L2 无 → 命中 L3 工厂 → 得到 A 的早期引用（无代理则原对象）
7       ★ B 注入的是 A-early；A-early 晋升 L2，L3 删除
8     B 初始化完成 → B 进 L1，从创建中集合移除
9   回到 A 的 populateBean：拿到成品 B
10  A 初始化（此时若走正常 AOP → 在 BPP-after 创建代理 A'）
11  doCreateBean 末尾比对：
    earlySingletonReference != null 且 exposedObject == bean
      → 用 L2 的早期引用作为暴露对象
    否则抛 BeanCurrentlyInCreationException
```

**关键在第 11 步**：如果 A 被循环依赖引用过（L2 有值），而 A 又本该被代理，Spring 发现"别人拿到的早期引用"和"最终成品"不是同一个对象怎么办？——答案是**在 getEarlyBeanReference 里提前做代理**。

## 四、为什么必须是三级，两级不行？

假设只有 L1+L2，实例化后立刻把对象放进 L2：

- 意味着**每个 Bean 都要在初始化前判断一次是否需要代理**，绕过了 BPP-after 的标准代理时机，`@Async`、循环依赖、普通 Bean 三条路径的创建逻辑全部要分叉。
- L3 用 ObjectFactory 把"是否代理、如何代理"的决策**推迟到真的有人来循环引用时**。没有循环依赖的 Bean（绝大多数）全程走标准路径，工厂直接被丢弃。

一句话：**L3 存在的唯一理由，是让 AOP 代理的创建时机在不被循环引用时保持标准（初始化之后）。** `getEarlyBeanReference` 内部调的就是 `SmartInstantiationAwareBeanPostProcessor.getEarlyBeanReference` —— 只有 `AnnotationAwareAspectJAutoProxyCreator` 等实现了这个接口。

## 五、三级缓存解决不了什么

| 场景 | 结果 | 原因/解法 |
|---|---|---|
| **构造器注入**循环依赖 | ❌ 直接报错 | 实例化阶段就需要对方，没有"半成品"可暴露。改 setter / `@Lazy` |
| **prototype** 循环依赖 | ❌ 报错 | 多例不进缓存，无法提前暴露。只能改设计 |
| `@Async` 方法互调的循环依赖 | ⚠️ 代理不一致 | A 的早期引用是原对象，`@Async` 代理在初始化后才包，可能收到 `BeanCurrentlyInCreationException` 或异步失效 |
| XML `factory-method` 等复杂创建 | ⚠️ 不可靠 | 提前暴露的引用语义不明 |
| Bean 自身循环引用（A→A） | ❌ 报错 | 无意义依赖 |

`@Lazy` 解构造器循环依赖的原理：注入的是**代理占位符**，首次方法调用才真正 getBean，把解析推迟到容器就绪后——不是"解决"，是"绕开"。

## 六、Boot 2.6+ 默认关闭循环依赖

```yaml
spring:
  main:
    allow-circular-references: false   # 2.6 起默认
```

官方立场：**循环依赖是设计问题，应该重构而不是靠缓存兜底。** 升级 Boot 后突然启动失败报 `circular dependency`，两个选择：

1. 正确做法：拆分类职责、引入事件解耦（`ApplicationEvent`）、或中间层反转依赖。
2. 临时续命：`allow-circular-references=true`，开 issue 记债。

## 七、动手验证

```java
@Test
void circularProxyIdentity() {
    // A→B, A 有 @Transactional 时：B 拿到的 A 和容器里的 A 是否同一代理？
    A a = ctx.getBean(A.class);
    B b = ctx.getBean(B.class);
    assertThat(b.getA()).isSameAs(a);   // 2.6 前默认通过；关掉缓存则启动即失败
}
```

在 `getEarlyBeanReference` 打断点可观察到：无循环依赖的 Bean 该断点根本不命中——L3 工厂被静默丢弃，这正是"三级"的延迟设计。

## 八、小结

- 查找顺序 L1→L2→L3，L3 是"决定是否提前代理"的延迟决策点。
- 三级缓存只救 setter/字段注入的单例 Bean；构造器、prototype、@Async 场景各有边界。
- Boot 2.6 默认禁循环依赖是方向性纠偏，别急着开开关，先看依赖图。
- 缓存保证了"引用一致性"：无论谁先拿到 A，拿到的都是同一个（代理）对象。
- 下一篇讲 AOP 源码：代理如何在 BPP-after 与 getEarlyBeanReference 两个入口殊途同归。
