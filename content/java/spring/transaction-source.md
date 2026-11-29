---
weight: 6
aliases: ["/posts/spring-transaction-source/"]
title: "Spring 源码解析（五）：@Transactional 的实现链路与传播行为源码"
date: 2026-11-29 14:54:00
description: "TransactionInterceptor → TransactionAspectSupport → AbstractPlatformTransactionManager 的 getTransaction/commit 主干，拆解 7 种传播行为的挂起与恢复实现，以及事务失效的完整清单。"
categories: [Java]
tags: [Spring, 源码解析, 事务, Transactional]
---

## 一、一条调用链

`@Transactional` 是 AOP 的一个具体应用，链路：

```text
代理方法被调用
→ TransactionInterceptor#invoke          （MethodInterceptor，AOP 系列里的拦截器）
  → TransactionAspectSupport#invokeWithinTransaction
    → createTransactionIfNecessary        → tm.getTransaction(def)   【开/ join / 挂起】
    → invocation.proceed()                → 目标方法执行
    → commitTransactionAfterReturning     → tm.commit(status)        【提交】
    → completeTransactionAfterThrowing    → tm.rollback / rollbackGlobalized
→ cleanupAfterTransaction                 → 恢复被挂起的事务
```

`getTransaction` 与 `commit` 的全部复杂度，都在处理一件事：**当前线程已有事务 vs 没有事务时，新声明要"怎么表现"**——这就是传播行为。

## 二、状态寄存器：TransactionStatus 与 ThreadLocal

`TransactionSynchronizationManager` 维护两个 ThreadLocal：

```java
private static final ThreadLocal<Map<TransactionManager, Object>> resources;    // 连接/事务对象
private static final ThreadLocal<Set<TransactionSynchronization>> synchronizations; // 回调钩子
```

"事务上下文"本质就是**当前线程绑定的那一条数据库连接**。推论立刻成立：

- 异步线程（`@Async`、线程池）里没有 ThreadLocal → **事务不跨线程**，子线程开新事务或无事务。
- 连接池耗尽常常是因为事务里套了远程调用，长事务霸占连接。

## 三、getTransaction 主干（AbstractPlatformTransactionManager）

```java
public final TransactionStatus getTransaction(TransactionDefinition def) {
    if (def.getPropagationBehavior() == PROPAGATION_MANDATORY) { ...不存在则抛异常... }
    if (def == PROPAGATION_REQUIRED || NESTED || REQUIRES_NEW ...) {
        TransactionData td = doBegin(transaction, def);       // 新物理事务
        status = new DefaultTransactionStatus(td, ...);
        prepareTransactionStatus(def, status, true, ...);     // ★ 传播逻辑在这
    }
}
```

七种传播的行为矩阵：

| 传播 | 已有事务 | 无事务 | 源码要点 |
|---|---|---|---|
| REQUIRED | 加入 | 新建 | 默认；直接复用 SuspendedResource |
| SUPPORTS | 加入 | 非事务执行 | `isExistingTransaction` 分支 |
| MANDATORY | 加入 | **抛异常** | 强校验必须在事务内 |
| REQUIRES_NEW | **挂起旧的，新建** | 新建 | `doSuspend` 把连接从 ThreadLocal 摘走 |
| NOT_SUPPORTED | **挂起旧的，非事务** | 非事务 | 适合"记录日志不要回滚" |
| NEVER | **抛异常** | 非事务 | 防御性断言 |
| NESTED | 嵌套 savepoint | 新建 | `doBeginNestedTransactionOnTopOfRoot`，仅 JDBC 支持 |

**挂起（suspend）的实现**：把 `dataSource → connection` 从 ThreadLocal `unbind`，存进 `SuspendedResourcesHolder`，新方法绑自己的新连接；外层方法 `cleanupAfterTransaction` 时再 `doResume` 装回去。理解了挂起 = 换 ThreadLocal，就理解了 REQUIRES_NEW 为什么"独立提交回滚互不影响"，也理解了它对**连接池的压力翻倍**。

## 四、commit 的提交前夜

```java
public final void commit(TransactionStatus status) {
    if (status.isCompleted()) throw ...;          // 重复提交防御
    if (status.isRollbackOnly()) { rollback(status); return; }  // ★
    ...
    doCommit(status);                             // conn.commit()
    ...
}
```

`isRollbackOnly` 对应 `setRollbackOnly()` 的编程式标记——哪怕声明的 propagation 是 REQUIRED 且你正常返回，**全局回滚标记优先**。嵌套事务里内层标记 rollbackOnly、外层吞掉异常继续 commit，会抛 `UnexpectedRollbackException`：经典"我 catch 了异常为什么还回滚"的答案。

## 五、rollbackFor 与回滚判定

```java
// TransactionAspectSupport#completeTransactionAfterThrowing
if (exception != null && txInfo.txStatus.isNewTransaction() ... ) {
    if (isRollbackOnException(exception)) rollback(); else commit();
}

// RuleBasedTransactionAttribute#rollbackOn：匹配 rollbackFor 白名单，
// 再匹配 rollbackForClassName/noRollbackFor，默认只在 Error/RuntimeException 回滚
```

**默认不回滚受检异常**是最高频事故源。规范建议：方法上显式 `@Transactional(rollbackFor = Exception.class)`，并配合全局检查（ArchUnit 规则一条即可覆盖）。

## 六、事务失效清单（源码视角版）

| 失效 | 源码原因 |
|---|---|
| 方法非 public | `AbstractFallbackTransactionAttributeSource#computeTransactionAttribute` 直接返回 null |
| 同类自调用 | AOP 系列结论：没经过代理 |
| 类没被 Spring 管理 | 没代理 |
| `@Transactional` 打在接口且用 CGLIB | 注解查找策略（接口注解需 `allowIfInterfaceMethods` 类配置；Boot 建议注解放实现类/方法） |
| 传播设成 NOT_SUPPORTED/SUPPORTS 却期待事务 | 语义本来就不开事务 |
| 多线程 | ThreadLocal 不跨线程 |
| 数据源多但事务管理器没指定 | `@Transactional("otherTxManager")`，默认绑错 DataSource |
| MyBatis mapper 异常被 catch 后返回 | 事务切面根本没看到异常（见第五篇 rollbackFor） |
| 引擎不支持 | 如 NESTED 配 JTA（非 savepoint 能力） |

## 七、事务同步钩子（实战最常用）

```java
TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
    @Override public void afterCommit() { mqProducer.send(event); }   // 事务提交后才发 MQ
});
```

这是**"本地事务 + MQ"最终一致性**的最轻量方案；更严谨用事务消息（半消息 + 回查，实战篇展开）。与之等价的注解写法：`@TransactionalEventListener(phase = AFTER_COMMIT)`。

## 八、小结

- 事务 = AOP 拦截器 + ThreadLocal 连接绑定 + 传播矩阵；挂起和恢复只是 ThreadLocal 的摘除与装回。
- rollbackOnly 标记优先于 commit 指令；默认不回滚受检异常，显式 `rollbackFor` 是铁律。
- 事务不跨线程、不跨代理绕行，这两条能解释八成的"事务失效"。
- 至此 Spring 源码五篇完结：refresh 骨架 → Bean 生命周期 → 循环依赖 → AOP 代理 → 事务。Boot 与 Spring 两条线在 ConfigurationClassPostProcessor 与 BPP 体系处完全合流。接下来进入 Spring Cloud 高并发实战系列。
