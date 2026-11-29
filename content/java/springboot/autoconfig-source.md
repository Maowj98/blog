---
weight: 3
aliases: ["/posts/spring-boot-autoconfig-source/"]
title: "Spring Boot 源码解析（二）：自动装配机制从注解到生效"
date: 2026-11-29 14:06:00
description: "拆解 @EnableAutoConfiguration → AutoConfigurationImportSelector → 条件注解过滤 → 配置类生效的完整链路，并解释 2.7/3.x imports 文件迁移与排除失效等坑。"
categories: [Java]
tags: [SpringBoot, 源码解析, 自动装配]
---

## 一、问题从哪来

`@SpringBootApplication` 是三个注解的组合，其中真正撑起"约定优于配置"的是 `@EnableAutoConfiguration`：

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@Import(AutoConfigurationImportSelector.class)   // ★ 关键
public @interface EnableAutoConfiguration {
    String[] exclude() default {};
    Class<?>[] excludeFilters() default {};
}
```

一句话概括自动装配：**把 classpath 里所有 jar 的候选配置类读进来 → 用条件注解层层过滤 → 剩下的注册进容器**。

## 二、导入选择器源码

`AutoConfigurationImportSelector` 继承 `DeferredImportSelector`，"Deferred"是精髓——**它的处理被推迟到所有用户配置解析完之后**，保证用户显式配置优先于自动配置。

```java
public String[] selectImports(AnnotationMetadata metadata) {
    // 1. 加载所有候选全类名
    List<String> configurations = getCandidateConfigurations(annotationMetadata, attributes);
    // 2. 去重
    configurations = removeDuplicates(configurations);
    // 3. 处理 exclude / excludeFilters
    Set<String> exclusions = getExclusions(annotationMetadata, attributes);
    configurations.removeAll(exclusions);
    // 4. ★ 条件过滤（真正的重头戏）
    configurations = getConfigurationClassFilter().filter(configurations);
    // 5. 发布事件，交给 ConfigurationClassParser 解析
    fireAutoConfigurationImportEvents(configurations, group);
    return configurations.toArray(new String[0]);
}
```

### 候选从哪加载

```java
protected List<String> getCandidateConfigurations(...) {
    List<String> configurations = SpringFactoriesLoader.loadFactoryNames(
        getSpringFactoriesType(), getBeanClassLoader());
    return configurations;
}
```

- **2.7 之前**：读 `META-INF/spring.factories` 的 `org.springframework.boot.autoconfigure.EnableAutoConfiguration=` 键。
- **2.7 ~ 3.x**：迁移到 `META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`，一行一个类名。
- **3.x 起**：spring.factories 中的自动配置条目**彻底失效**——这是升级 Boot 3 后"自动配置莫名消失"的第一嫌疑人。

## 三、条件过滤：两层求值

过滤由 `AutoConfigurationImportFilter` 完成，默认实现 `OnClassCondition` 先做**粗筛**（不加载类，直接读 `spring-autoconfigure-metadata.properties`，秒级）；细筛则由 `ConfigurationClassPostProcessor` 解析每个类上的条件注解完成。

条件注解家族：

```java
@Configuration(proxyBeanMethods = false)
@ConditionalOnClass(RedisOperations.class)              // classpath 有 Redis 才装配
@EnableConfigurationProperties(RedisProperties.class)   // 让 Properties 类生效
@Import({ LettuceConnectionConfiguration.class, JedisConnectionConfiguration.class })
public class RedisAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean(name = "redisTemplate")   // 用户没定义才注册 ★
    public RedisTemplate<Object, Object> redisTemplate(RedisConnectionFactory f) { ... }

    @Bean
    @ConditionalOnSingleCandidate(RedisConnectionFactory.class) // 多个连接工厂时按名字选
    public StringRedisTemplate stringRedisTemplate(RedisConnectionFactory f) { ... }
}
```

| 注解 | 语义 | 典型坑 |
|---|---|---|
| `@ConditionalOnClass` | 类存在生效 | 用字符串值可避免类加载失败 |
| `@ConditionalOnMissingBean` | 容器中无该 Bean 生效 | **同一个配置类内部，Bean 定义顺序影响结果** |
| `@ConditionalOnProperty` | 配置项匹配生效 | `havingValue` 不写时，只要值是 false 以外都算 true |
| `@ConditionalOnWebApplication` | Web 类型匹配 | 3.x 拆分为更细的类型枚举 |

`@ConditionalOnMissingBean` 是"用户优先"的实现机制：自动配置类处理顺序在用户配置之后（Deferred 的意义），所以用户已定义 Bean 时，条件不成立，自动配置让路。

## 四、装配顺序控制

```java
@AutoConfiguration(after = DataSourceAutoConfiguration.class)
public class MyCacheAutoConfiguration { ... }
```

3.x 用 `@AutoConfiguration(before/after)` 显式排序（旧版靠 `AutoConfigureBefore/After` + spring.factories 的顺序）。排序影响的是**同一条件冲突时的胜负**——比如两个自动配置都注册 `RestTemplate`，排后的 `@ConditionalOnMissingBean` 会落空。

## 五、排障工具箱

### 1. 条件评估报告

```properties
debug=true
# 或 --condition-evaluation-report
```

输出三段：`Positive matches`（生效及原因）、`Negative matches`（未生效及卡在哪条条件）、`Exclusions`。90% 的"我的配置为什么没生效"看它就能定位。

### 2. Actuator 端点

`GET /actuator/conditions` 可拿到同样数据的 JSON，适合线上排查。

### 3. 验证 imports 是否被识别

```bash
unzip -l my-starter.jar | grep AutoConfiguration.imports
```

## 六、亲手验证一条链路

写个最小的调试断点组合：

```java
public class DebugEntryPoint {
    public static void main(String[] args) {
        // 断点 1: AutoConfigurationImportSelector#getAutoConfigurationEntry
        //        —— 看候选列表进来多少、过滤后剩多少
        // 断点 2: OnClassCondition#getMatchOutcome
        //        —— 看某个配置类因缺哪个类被否
        SpringApplication.run(DebugApp.class, args);
    }
}
```

## 七、小结

- 自动装配 = SPI 加载候选 + Deferred 延迟处理 + 条件注解过滤，三层机制合起来实现"有 jar 就生效、有配置就让路"。
- 2.7→3.x 的 imports 文件迁移是升级高频雷区。
- `@ConditionalOnMissingBean` 依赖处理顺序，不要在同一配置类里对它过度自信。
- 出问题时先开 `debug=true`，条件评估报告是唯一权威。
- 理解了这套机制，自定义 Starter（第三篇）就是把"候选 + 条件"两件事做对。
