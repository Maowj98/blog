---
weight: 7
aliases: ["/posts/spring-hot-reload/"]
title: "改完代码不想重启服务：spring-hot-reload 插件的由来、原理与关键源码"
date: 2026-12-07 21:45:00
description: "以 spring-hot-reload 为例，讲清一个 IDEA 热加载插件为什么要做、如何用 CompilerManager 增量编译、mtime 快照收集改动类、DebuggerManagerThread + JDI redefineClasses 完成 HotSwap，以及 JVM HotSwap 边界之外如何做 Spring 感知与重启兜底。"
categories: [Java]
tags: [SpringBoot, IDEA插件, HotSwap, JDI, 热部署, 源码解析]
---

项目地址：[github.com/Maowj98/spring-hot-reload](https://github.com/Maowj98/spring-hot-reload)，MIT 协议，IDE 兼容 IDEA 2024.1 ~ 2025.3（Community / Ultimate 均可）。

这是一个面向 Spring 项目的 **IntelliJ IDEA 热编译插件**：改完 Java 代码后，增量编译并把新字节码直接热替换进正在 Debug 运行的 Spring 应用，不需要重启服务。这篇文章聊聊当初为什么要写它、它是怎么跑起来的，以及几个真正值得看的关键源码片段。

## 一、为什么写这个插件

日常写 Spring Boot 最耗时的不是写代码，是**等重启**。改一行 `if` 判断，重启一次应用：销毁上下文、重新扫描 Bean、重连数据库/注册中心、等 Tomcat 起来，大项目几十秒到几分钟，一天几十次，累积起来很可观。

IDEA 自带 *Reload Changed Classes* 本来就能做类重定义，问题是它**只管 JVM，不管 Spring**：

| 场景 | 期望的行为 |
|------|-----------|
| 改了 `@Service` 里的方法体 | 热替换即可，单例 Bean 引用不变，下次调用走新逻辑 |
| 改了 `@Configuration` 里的 `@Bean` 结构 | 明确提示 Bean 定义在启动期已固化，需要重启 |
| 新增了一个 `@Component` 类 | 目标 VM 里该类未加载，容器也不会重新扫描，应走重启兜底 |
| 增删方法 / 字段 | JVM HotSwap 硬限制，应报告失败并给出原因 |

现实是，这几种情况 IDE 往往都给你一个绿色的 "Reloaded 1 class"，然后你盯着日志怀疑人生——**静默失败比明确失败更贵**。而其它方案各有各的代价：

- **spring-boot-devtools**：支持结构变更，但重启整个上下文，秒级；
- **JRebel**：毫秒级且支持结构变更，商业授权；
- **DCEVM + HotswapAgent**：支持结构变更，但要换 JDK；
- **IDEA 自带 Reload Changed Classes**：免费、毫秒级，但只做类重定义，不收集内部类、不处理多个 ClassLoader、不给失败原因。

所以这个插件的目标定得很克制：

> **能热替换的原子化完成（编译 → 收集 → 分析 → 替换 → 通知一次做完），不能热替换的给出明确原因并自动兜底，而不是静默失败。**

还有一半理由是「把链路跑通」：IntelliJ Platform 的编译器 API、调试器 API、JDI 这三套东西散落在文档和源码里，真正串成一个可用插件的样例很少。写完之后它同时也可以是一份二次开发参考——想接 DCEVM、想做 Spring 上下文级刷新，都有明确的落点。

## 二、整体架构

一次触发的完整链路：

```text
触发（快捷键 / 菜单 / 右键 / 保存事件防抖）
   │
   ├─ 保存所有未保存文档 FileDocumentManager.saveAllDocuments()
   ├─ 快照：各模块输出目录 .class → lastModified
   ├─ CompilerManager.make(scope, callback)   增量编译（自动处理模块依赖链）
   │      编译错误 / 取消 → 通知并中止，绝不灌入不一致的字节码
   ├─ 再扫描输出目录对比快照 → 收集改动类 + 关联内部类 / 匿名类 / Lambda
   ├─ PSI 分析 8 类 Spring 注解 → 生成语义提示
   ├─ DebuggerManagerEx.getSessions() → 过滤 isAttached() && canRedefineClasses()
   │      无目标 VM → 直接走 DevTools / Actuator 兜底
   └─ DebuggerManagerThread 上 redefineClasses
          整批成功 → 通知成功 + Spring 提示
          整批失败 → 按顶层类分组逐组重试 → 仍有失败 / 未加载 → 重启兜底
```

代码结构（约 15 个类，没有多余抽象）：

```text
src/main/java/com/github/springhotreload/
├── action/SpringHotReloadAction.java        # 菜单/快捷键入口，按上下文选择模块范围
├── core/
│   ├── HotReloadService.java               # 主编排：编译 → 收集 → 分析 → 替换 → 兜底
│   ├── ChangedClass.java                   # 改动类模型（全限定名 + .class 路径）
│   ├── ChangedClassCollector.java         # 输出目录快照 / diff / 内部类归组
│   ├── DebugVmLocator.java                 # 定位已 attach 且支持 HotSwap 的目标 JVM
│   └── HotSwapExecutor.java                # JDI redefine，整批 → 逐组降级
├── spring/
│   ├── SpringClassAnalyzer.java            # PSI 识别 Spring 注解并生成语义提示
│   └── SpringRestartFallback.java          # DevTools trigger / Actuator restart
├── settings/                              # PersistentStateComponent 配置持久化 + Settings 界面
├── listener/                              # 文件保存监听 + 防抖、启动时注册
└── notify/HotReloadNotifier.java          # 统一气泡通知
```

技术栈只有三块：`org.jetbrains.intellij.platform` 2.1.0 + bundled plugin `com.intellij.java`（编译器 API、调试器 API、PSI）+ JDK 自带的 `com.sun.jdi`。JDK 17，`gradlew buildPlugin` 出包。

## 三、原理：一次热编译到底发生了什么

### 3.1 触发与编译

入口很薄：`AnAction` 从 `CommonDataKeys.VIRTUAL_FILE` 判断当前是不是 Java 文件，是就只编译该文件所在模块，否则编译全项目；自动模式则由 `FileDocumentManagerListener.beforeDocumentSaving` 加一个 `Alarm` 防抖（默认 1500ms）合并连续保存。

```java
// SpringHotReloadAction.java（节选）
Module[] modules = null;
VirtualFile file = e.getData(CommonDataKeys.VIRTUAL_FILE);
if (file != null && "java".equals(file.getExtension())) {
    Module module = ModuleUtilCore.findModuleForFile(file, project);
    if (module != null) modules = new Module[]{module};
}
HotReloadService.getInstance(project).hotReload(modules);
```

真正干活的是 `CompilerManager.make(scope, callback)`。`ModuleCompileScope(project, targetModules, true)` 的第三个参数 `includeDependentModules` 让 IDE 自己处理依赖链，不需要我手写模块拓扑。**编译有错误就中止**，这一步是安全底线：绝不让半编译的字节码进入运行中的 JVM。

### 3.2 改动类怎么找：mtime 快照，而不是编译事件

这是整个插件最核心的一个决定。编译事件（`CompilationStatusListener`）只能告诉你"编译结束了"，给不出"本次真正产出了哪些 `.class`"。所以改成编译前后各扫一次输出目录：

```java
// ChangedClassCollector.java（节选）
public static Map<Path, Long> snapshot(Project project, Module[] modules) {
    Map<Path, Long> result = new LinkedHashMap<>();
    for (Module module : modules) {
        for (Path outputRoot : outputRoots(project, module)) {
            scan(outputRoot, result);           // .class 路径 -> lastModifiedMillis
        }
    }
    return result;
}

private static void scan(Path root, Map<Path, Long> sink) {
    if (!Files.isDirectory(root)) return;
    try (Stream<Path> stream = Files.walk(root)) {
        stream.filter(p -> p.toString().endsWith(".class")).forEach(p -> {
            try { sink.put(p, Files.getLastModifiedTime(p).toMillis()); }
            catch (IOException ignored) { }
        });
    } catch (IOException ignored) { }
}
```

输出目录不写死 `out/`，统一走 `CompilerPaths.getModuleOutputDirectory(module, false/true)`，Gradle / Maven 项目跟着 IDE 模块配置走。`toQualifiedName()` 把相对路径还原成全限定名：`com/foo/Bar$1.class` → `com.foo.Bar$1`。

编译后 diff 出新增或 mtime 变化的类，然后**强制补上内部类**：

```java
// collectChanges() 第二步：即使内部类字节码没变，也同批 redefine
for (Map.Entry<Path, Long> entry : after.entrySet()) {
    String qName = toQualifiedName(project, modules, entry.getKey());
    if (qName == null || changed.containsKey(qName)) continue;
    int idx = qName.indexOf('$');
    if (idx > 0 && changedTopLevels.contains(qName.substring(0, idx))) {
        changed.put(qName, new ChangedClass(qName, entry.getKey()));
    }
}
```

原因很实在：只替换 `Foo.class` 而不替换 `Foo$1.class`，匿名类仍持有旧版本外层类的引用，很容易触发 `ClassFormatError` / `NoClassDefFoundError`。快照法不依赖编译器内部实现，对 javac、Eclipse 编译器、Lombok 注解处理、增量编译都成立，而且天然能发现内部类。

### 3.3 Spring 语义：为什么必须"感知容器"

JVM HotSwap 只换字节码，Spring 容器对此一无所知。所以在替换前用 PSI 读改动类的注解：

```java
// SpringClassAnalyzer.java
private static final Set<String> COMPONENT_ANNOTATIONS = Set.of(
        "org.springframework.stereotype.Component",
        "org.springframework.stereotype.Service",
        "org.springframework.stereotype.Repository",
        "org.springframework.stereotype.Controller",
        "org.springframework.web.bind.annotation.RestController",
        "org.springframework.context.annotation.Configuration",
        "org.springframework.boot.autoconfigure.SpringBootApplication",
        "org.springframework.boot.context.properties.ConfigurationProperties"
);

public static Analysis analyze(Project project, List<ChangedClass> classes) {
    return ReadAction.compute(() -> {          // PSI 读必须在 ReadAction 里
        Analysis analysis = new Analysis();
        JavaPsiFacade facade = JavaPsiFacade.getInstance(project);
        for (ChangedClass changed : classes) {
            if (changed.isInnerClass()) continue;
            PsiClass psiClass = facade.findClass(
                    changed.getQualifiedName(), GlobalSearchScope.allScope(project));
            // ... 遍历 getModifierList().getAnnotations() 收集命中注解
        }
        return analysis;
    });
}
```

分析不改变流程，只生成一句提示，但它把"绿灯却没生效"变成了可解释的：普通 `@Service` 方法体热替换后已注入的单例引用不变、下次调用即走新逻辑；`@Configuration` / `@Bean` 结构改动则明确提醒"Bean 定义在启动期已固化，需要重启"；新增类标记为「未加载」，容器不会重新扫描。

### 3.4 JDI HotSwap：最讲究线程模型的一段

定位目标 VM 要过两道筛：`session.isAttached()` 和 `proxy.canRedefineClasses()`。远程 JVM Debug 同样适用，只要带 JDWP。

```java
// DebugVmLocator.java
public static List<Target> findTargets(Project project) {
    List<Target> targets = new ArrayList<>();
    for (DebuggerSession session : DebuggerManagerEx.getInstanceEx(project).getSessions()) {
        if (!session.isAttached()) continue;
        VirtualMachineProxyImpl proxy = session.getProcess().getVirtualMachineProxy();
        if (proxy == null || !proxy.canRedefineClasses()) continue;
        targets.add(new Target(session, proxy, proxy.getVirtualMachine()));
    }
    return targets;
}
```

注意 `VirtualMachineProxyImpl` 在 **`com.intellij.debugger.jdi`** 包，不是 `engine` 包；`DebuggerManagerEx.getInstanceEx(project).getSessions()` 才是拿 `DebuggerSession` 的正确入口。这两个是查文档时最容易踩的坑。

`redefineClasses()` 内部有 `DebuggerManagerThreadImpl.assertIsManagerThread()` 断言，直接调用会崩。所以命令必须投递到 Manager 线程，再由调用方用 `CompletableFuture` 同步等结果（60s 超时）：

```java
// HotSwapExecutor.java（节选）
public static Result execute(Target target, List<ChangedClass> classes) {
    Result result = new Result();
    CompletableFuture<Void> done = new CompletableFuture<>();

    target.debuggerSession.getProcess().getManagerThread().invoke(new DebuggerCommandImpl() {
        @Override protected void action() {
            try {
                doRedefine(target, classes, result);
                done.complete(null);
            } catch (VMDisconnectedException e) {
                result.vmDisconnected = true;
                done.complete(null);
            } catch (Throwable t) { /* 整类标记失败 */ done.complete(null); }
        }
        @Override protected void commandCancelled() { /* 标记取消 */ done.complete(null); }
    });

    try { done.get(TIMEOUT_SECONDS, TimeUnit.SECONDS); }
    catch (Exception e) { /* 超时标记失败 */ }
    return result;
}
```

`doRedefine()` 跑在 Manager 线程上，做三件事：

```java
// 1. classesByName 找已加载类；未加载的记入 notLoaded
List<ReferenceType> loaded = target.virtualMachine.classesByName(changed.getQualifiedName());
if (loaded == null || loaded.isEmpty()) { result.notLoaded.add(...); continue; }
byte[] bytes = Files.readAllBytes(changed.getClassFile());
// 同名类可能被多个 ClassLoader 加载（devtools RestartClassLoader），全部替换
for (ReferenceType ref : loaded) { batch.put(ref, bytes); names.put(ref, name); }

// 2. 整批 redefine
try {
    target.vmProxy.redefineClasses(batch);
    result.redefined.addAll(names.values());
    return;
} catch (Throwable batchError) {
    LOG.info("Batch redefine failed, fallback to per-class: " + batchError.getMessage());
}

// 3. 整批失败 → 按「顶层类 + 其内部类」分组逐组替换
Map<String, Map<ReferenceType, byte[]>> groups = new LinkedHashMap<>();
for (Map.Entry<ReferenceType, byte[]> e : batch.entrySet()) {
    String name = names.get(e.getKey());
    String top = name.contains("$") ? name.substring(0, name.indexOf('$')) : name;
    groups.computeIfAbsent(top, k -> new LinkedHashMap<>()).put(e.getKey(), e.getValue());
}
for (var group : groups.entrySet()) {
    try { target.vmProxy.redefineClasses(group.getValue()); /* 记成功 */ }
    catch (Throwable t) { /* 只把这一组标记为失败，并带出 reason */ }
}
```

**为什么整批失败要逐组重试？** `redefineClasses(Map)` 里只要有一个类是结构性变更（增删方法/字段），整批就抛 `UnsupportedOperationException`，一个都换不进去。按顶层类分组能隔离坏类，让其余类正常生效，同时精确定位到是哪几个类失败。这是"最大化成功数量 + 给出明确原因"的落点。

### 3.5 兜底：HotSwap 之外的世界

有失败、有未加载的新类、或者压根没有 Debug 会话时，走 `SpringRestartFallback`。两条策略都可选：

```java
// SpringRestartFallback.java（节选）
public static String tryRestart(Project project, Module[] modules, List<ChangedClass> classes) {
    State settings = HotReloadSettings.getInstance().getState();
    if (settings == null) return null;
    if (settings.devtoolsFallbackEnabled
            && touchDevtoolsTrigger(project, modules, settings.devtoolsTriggerFile)) return "DevTools";
    if (settings.actuatorRestartEnabled
            && callActuatorRestart(settings.actuatorRestartUrl)) return "Actuator";
    return null;
}

// 方案 A：往每个模块输出目录写 trigger 文件，DevTools 监测到变化后重启上下文
Files.writeString(trigger, String.valueOf(System.currentTimeMillis()), UTF_8);
VirtualFile vf = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(trigger);
if (vf != null) vf.refresh(false, false);

// 方案 B：POST /actuator/restart（spring-cloud-context 提供）
conn = (HttpURLConnection) URI.create(url).toURL().openConnection();
conn.setRequestMethod("POST"); conn.setDoOutput(true);
```

应用侧按需配置其一即可：

```yaml
# 方案 A
spring:
  devtools:
    restart:
      trigger-file: .reloadtrigger
# 方案 B
management:
  endpoint:
    restart:
      enabled: true
```

### 3.6 主编排与插件注册

`HotReloadService` 负责把所有环节串起来，两个细节值得注意：`AtomicBoolean running` 防重入；`CompileStatusNotification.finished(...)` 回调**在 EDT 上**，所以回调里只做分支判断，真正的 HotSwap 丢进 `Task.Backgroundable`。

```java
// HotReloadService.java（节选，删去通知与异常处理）
Map<Path, Long> before = ChangedClassCollector.snapshot(project, targetModules);
CompileScope scope = new ModuleCompileScope(project, targetModules, true);

compilerManager.make(scope, (aborted, errors, warnings, ctx) -> {
    try {
        if (aborted || errors > 0) return;                 // 编译不过，一个字节都不替换
        List<ChangedClass> changed =
                ChangedClassCollector.collectChanges(project, targetModules, before);
        if (changed.isEmpty()) return;
        reloadClasses(targetModules, changed);             // 后台任务：分析 → 定位 VM → HotSwap → 兜底
    } finally { running.set(false); }
});
```

`plugin.xml` 里注册了 service、configurable、notificationGroup、postStartupActivity 和 action：

```xml
<depends>com.intellij.modules.java</depends>
<depends>com.intellij.java</depends>

<extensions defaultExtensionNs="com.intellij">
    <applicationService serviceImplementation="...settings.HotReloadSettings"/>
    <projectService serviceImplementation="...core.HotReloadService"/>
    <applicationConfigurable parentId="tools" displayName="Spring Hot Reload" .../>
    <notificationGroup id="Spring Hot Reload" displayType="BALLOON"/>
    <postStartupActivity implementation="...listener.HotReloadStartupActivity"/>
</extensions>

<actions>
    <action id="SpringHotReload.HotReloadAction"
            class="...action.SpringHotReloadAction"
            text="Spring 热编译 (Hot Reload)">
        <add-to-group group-id="RunMenu" anchor="last"/>
        <add-to-group group-id="EditorPopupMenu" anchor="last"/>
        <keyboard-shortcut keymap="$default" first-keystroke="ctrl alt shift F9"/>
    </action>
</actions>
```

## 四、几个踩过的坑（二次开发重点）

1. **编译事件给不出 class 清单** —— 用输出目录 mtime 快照，不依赖编译器内部实现，还能顺带发现内部类和 Lombok 产物。
2. **内部类必须同批替换** —— `Foo.class` 换了而 `Foo$1.class` 没换，容易出现 `ClassFormatError` / `NoClassDefFoundError`。
3. **`redefineClasses` 必须在 DebuggerManagerThread** —— `VirtualMachineProxyImpl` 有 `assertIsManagerThread()` 断言，用 `getManagerThread().invoke(DebuggerCommandImpl)` 投递，`CompletableFuture` 等待。
4. **`classesByName()` 可能返回多个 `ReferenceType`** —— devtools 的 `RestartClassLoader` 与基础 ClassLoader 各加载一份同名类，全部替换才能保证运行中的 Bean 用的是新逻辑。
5. **整批失败要逐组重试** —— 一个结构性变更会毁掉整批 `redefineClasses`，分组能隔离坏类并精确报告原因。
6. **编译回调在 EDT** —— 别在里面做 JDI 调用或文件 IO，只做分支判断。
7. **API 包位置** —— `VirtualMachineProxyImpl` 在 `com.intellij.debugger.jdi`；拿会话用 `DebuggerManagerEx.getInstanceEx(project).getSessions()`。

## 五、能力边界与方案对比

JVM 标准 HotSwap 只允许**修改方法体**，这是 JVM 规范限制，不是插件缺陷：

| 变更类型 | 可否直接热替换 | 插件行为 |
|---------|--------------|---------|
| 方法体逻辑、返回值、异常 | ✅ | 直接 redefine |
| 静态常量 / 字符串常量 | ✅ | 直接 redefine（注意调用方可能已被 JIT 内联） |
| 新增 / 删除方法、字段 | ❌ | 报告失败 → 重启兜底 |
| 修改方法签名、继承关系 | ❌ | 报告失败 → 重启兜底 |
| 新增类（VM 未加载） | ❌ | 标记「未加载」→ 重启兜底 |
| 新增 `@Component` / `@Bean` | ❌ | 容器不重新扫描 → 重启兜底 |
| `@RequestMapping` 映射变更 | ⚠️ | 方法体可换，但 `HandlerMapping` 注册表不刷新 |

| 方案 | 结构性变更 | 速度 | 成本 |
|------|-----------|------|------|
| **本插件** | 靠兜底重启 | 毫秒级（方法体） | 免费 / 开源 |
| IDEA 自带 Reload Changed Classes | 不支持，仅提示 | 毫秒级 | 内置 |
| spring-boot-devtools | 支持（重启上下文） | 秒级 | 内置 |
| JRebel | 支持 | 毫秒级 | 商业授权 |
| DCEVM + HotswapAgent | 支持 | 毫秒级 | 需替换 JDK |

想做无感知的结构级热替换，可以基于本项目的 `HotSwapExecutor` 换成 DCEVM/JBR 的增强类重定义能力，替换点非常集中。

## 六、怎么用

1. **Debug 模式启动 Spring 应用**（本地 Debug 或 Remote JVM Debug）——这是 JDI HotSwap 的前提。远程应用加 `-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5005`，再用 IDEA 的 Remote JVM Debug 连上。
2. 修改 Java 代码，按 `Ctrl + Alt + Shift + F9`（macOS `⌃⌥⇧F9`）、`Run → Spring 热编译 (Hot Reload)` 或编辑器右键触发。
3. 查看右下角气泡，会列出**成功 / 未加载 / 失败**的类明细和 Spring 语义提示。
4. `Settings → Tools → Spring Hot Reload` 可开启「保存 Java 文件后自动热编译」（默认关闭）、配置防抖间隔和两种兜底策略。

在 Java 文件中触发只编译该文件所在模块，在 Project 视图等其它位置触发编译整个项目。多个调试会话会逐个执行并在通知里分别汇总。

构建与调试插件本身：`./gradlew buildPlugin`（首次会下载约 700MB 的 IDEA Community 发行包），`./gradlew runIde` 会启动一个装好插件的沙箱 IDEA，可直接断点调试。

## 七、结语与后续

这个插件没有发明新原理，它只是把 IntelliJ Platform 已有的三套 API 串成了一条**可解释、可兜底、不静默失败**的链路：能换的毫秒级换掉，不能换的把原因摆出来并自动重启。对日常开发来说，省下的就是那些"重启一次看看"的等待时间。

比较值得继续做的方向：

- 接入 DCEVM / JBR 增强类重定义，支持结构性变更；
- Spring 上下文级刷新（`RequestMappingHandlerMapping`、Bean 定义重载）；
- 支持 Gradle/Maven 委托构建下的输出目录发现；
- 工具窗口展示历史热替换记录与类级别 diff；
- 单元测试与 UI 测试覆盖。

欢迎提 Issue / PR。
