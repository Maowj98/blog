---
weight: 4
aliases: ["/posts/spring-boot-starter-source/"]
title: "Spring Boot 源码解析（三）：自定义 Starter 的完整工程实践"
date: 2026-11-29 14:12:00
description: "以 rate-limit-starter 为例，从模块划分、@ConfigurationProperties 绑定、条件装配、imports 注册到 actuator 健康检查，写一个生产可用的自定义 Starter。"
categories: [Java]
tags: [SpringBoot, 源码解析, Starter]
---

## 一、Starter 的本质

看完前两篇可以得出：Starter 没有任何魔法，它就是**把"依赖 + 自动配置 + 默认参数"打包成一个约定**。官方命名规范：

- `spring-boot-starter-xxx`：官方 starter
- `xxx-spring-boot-starter`：第三方（我们的选择）

推荐两模块结构（官方风格）：

```text
rate-limit-spring-boot-autoconfigure   # 自动配置逻辑（可测试、可复用）
rate-limit-spring-boot-starter         # 纯 pom，聚合依赖
```

团队内部项目也可以简化为单模块。

## 二、被集成方的 API 设计

假设已有一个限流核心库 `rate-limit-core`（不依赖 Spring）：

```java
public interface RateLimiter {
    boolean tryAcquire(String key);
}

public class SlidingWindowRateLimiter implements RateLimiter { ... }
```

**原则：核心库零 Spring 依赖**——这是它能被 Spring Boot / Quarkus / 裸 Java 复用的前提。

## 三、Properties 绑定

```java
@ConfigurationProperties(prefix = "company.ratelimit")
@Validated
public class RateLimitProperties {

    /** 总开关 */
    private boolean enabled = true;

    /** 窗口内最大请求数 */
    @Min(1)
    private int limit = 100;

    /** 窗口大小 */
    @DurationUnit(ChronoUnit.SECONDS)
    private Duration window = Duration.ofSeconds(1);

    /** 算法类型 */
    private Algorithm algorithm = Algorithm.SLIDING_WINDOW;

    public enum Algorithm { FIXED_WINDOW, SLIDING_WINDOW, TOKEN_BUCKET }
    // getter / setter 省略；3.x 建议用 record + @ConstructorBinding
}
```

绑定的底层是 `Binder`（第四篇细讲），这里注意三点：

1. **必须给出合理默认值**——Starter 的哲学是"零配置可用"。
2. `@DurationUnit` 让 `company.ratelimit.window=30s` 这种人类可读配置生效。
3. 想让 IDE 有自动补全，加 `spring-boot-configuration-processor` 依赖生成 metadata。

## 四、自动配置类

```java
@AutoConfiguration                          // 3.x；2.7 用 @Configuration + imports
@ConditionalOnClass(RateLimiter.class)      // core 在 classpath 才生效
@ConditionalOnProperty(prefix = "company.ratelimit",
                       name = "enabled", havingValue = "true", matchIfMissing = true)
@EnableConfigurationProperties(RateLimitProperties.class)
public class RateLimitAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean               // 用户自定义优先
    public RateLimiter rateLimiter(RateLimitProperties props) {
        return switch (props.getAlgorithm()) {
            case FIXED_WINDOW    -> new FixedWindowRateLimiter(props.getLimit(), props.getWindow());
            case SLIDING_WINDOW  -> new SlidingWindowRateLimiter(props.getLimit(), props.getWindow());
            case TOKEN_BUCKET    -> new TokenBucketRateLimiter(props.getLimit(), props.getWindow());
        };
    }

    @Bean
    @ConditionalOnBean(RateLimiter.class)
    public RateLimitInterceptor rateLimitInterceptor(RateLimiter limiter) {
        return new RateLimitInterceptor(limiter);   // 注册进 WebMvcConfigurer 另需一个配置
    }

    @Bean
    @ConditionalOnAvailableEndpoint(endpoint = HealthEndpoint.class)
    public RateLimitHealthIndicator rateLimitHealthIndicator(RateLimiter limiter) {
        return new RateLimitHealthIndicator(limiter);
    }
}
```

装配策略总结：

| 场景 | 手段 |
|---|---|
| 组件可选（依赖别的 jar） | `@ConditionalOnClass` |
| 用户可覆盖 | `@Bean` + `@ConditionalOnMissingBean` |
| 用户可关闭 | `@ConditionalOnProperty(matchIfMissing = true)` |
| 依赖别的 Bean 存在 | `@ConditionalOnBean` |

## 五、注册自动配置

`src/main/resources/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports`：

```text
com.company.ratelimit.autoconfigure.RateLimitAutoConfiguration
```

⚠️ Boot 3 里再写 spring.factories 不会报错、只会**静默失效**——这是最难排查的一类问题，CI 里加一条检查：

```bash
test -f target/classes/META-INF/spring/org.springframework.boot.autoconfigure.AutoConfiguration.imports
```

## 六、starter 聚合模块

```xml
<artifactId>rate-limit-spring-boot-starter</artifactId>
<dependencies>
    <dependency>
        <groupId>com.company</groupId>
        <artifactId>rate-limit-spring-boot-autoconfigure</artifactId>
    </dependency>
    <dependency>
        <groupId>com.company</groupId>
        <artifactId>rate-limit-core</artifactId>
    </dependency>
</dependencies>
```

使用方只需要：

```xml
<dependency>
    <groupId>com.company</groupId>
    <artifactId>rate-limit-spring-boot-starter</artifactId>
    <version>1.0.0</version>
</dependency>
```

```properties
company.ratelimit.limit=50
company.ratelimit.window=10s
```

零 Java 代码，限流已生效——这就是 Starter 的价值。

## 七、测试要点

```java
@SpringBootTest(properties = "company.ratelimit.algorithm=TOKEN_BUCKET")
@ImportAutoConfiguration(RateLimitAutoConfiguration.class)
class RateLimitAutoConfigurationTest {

    @Autowired ApplicationContext ctx;

    @Test
    void tokenBucketChosen() {
        assertThat(ctx.getBean(RateLimiter.class))
            .isInstanceOf(TokenBucketRateLimiter.class);
    }

    @Test
    void backsOffWhenUserDefinesBean() {
        // 用 ApplicationContextRunner 验证"用户优先"最方便
        new ApplicationContextRunner()
            .withConfiguration(AutoConfigurations.of(RateLimitAutoConfiguration.class))
            .withBean(RateLimiter.class, () -> key -> true)
            .run(c -> assertThat(c.getBean(RateLimiter.class))
                .isNotInstanceOf(TokenBucketRateLimiter.class));
    }
}
```

`ApplicationContextRunner` 是官方推荐的自动配置测试工具，能精确模拟"有没有某 Bean / 某配置"的组合，**比起整个容器快一个数量级**。

## 八、小结

- Starter = 依赖聚合 + AutoConfiguration + Properties，三件套。
- "条件装配四板斧"（OnClass / OnProperty / OnMissingBean / OnBean）决定行为边界。
- Boot 3 的 imports 文件注册是静默失效高危点，务必进 CI 校验。
- 用 ApplicationContextRunner 测装配逻辑，别用全量容器。
- 下一篇讲内嵌 Tomcat：`ServletWebServerApplicationContext.onRefresh()` 到 Tomcat 实例启动之间发生了什么。
