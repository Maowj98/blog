---
aliases: ["/redis/sds-source/"]
weight: 1
title: "Redis 源码解析（一）：SDS——一个字符串背后的内存设计哲学"
date: 2026-11-30 10:20:00
description: "以 sds.h/sds.c 为主线，拆解 Redis 为什么不用 C 字符串：五种 sdshdr 头部的选型逻辑、空间预分配与惰性释放、二进制安全，以及这套设计对业务代码的启示。"
categories: [Redis]
tags: [Redis, 源码解析, SDS, 数据结构]
---

## 一、为什么 Redis 源码要从 SDS 讲起

做了这么多年架构，我有个习惯：看一个项目的功力，不看核心功能，先看它最底层、最不起眼的那部分代码写得怎么样。Redis 是 C 写的，C 里最基础的东西就是字符串，而 Redis 给 C 字符串动了一次"手术"——这就是 SDS（Simple Dynamic Strings）。

很多人面试能背出"SDS 比 C 字符串好，有 len 字段"，但说不出好在哪一层。今天我们把 `sds.h` 和 `sds.c` 摊开，看 Redis 的作者 antirez 是怎么在**每一个字节的内存**上做权衡的。这个思路会贯穿整个 Redis 源码系列——Redis 的性能，一半来自事件模型，另一半就来自这种对内存的斤斤计较。

## 二、先看问题：C 字符串的三个硬伤

C 语言字符串就是 `char[]` + 结尾的 `\0`，这带来三个无法回避的问题：

```c
char buf[] = "hello";
strlen(buf);        // O(n)：每次都要扫到 '\0'
strcat(buf, src);   // 溢出风险：不检查 buf 剩余空间，靠程序员自律
```

1. **获取长度 O(n)**——`strlen` 每次全量扫描。对 Redis 这种 `SET key` 之后会被高频读写的场景，`STRLEN`、追加、校验到处都要长度，O(n) 是不可接受的。
2. **缓冲区溢出**——`strcat`/`strcpy` 不检查目标空间，C 标准库把安全责任丢给了调用者。键的合并、追加一旦疏忽就是内存越界，而越界在中大型系统里往往表现为"偶现的诡异 bug"，排查成本极高。
3. **二进制不安全**——`\0` 是结束符，那内容里出现 `\0` 就断了。图片、序列化后的 protobuf、用户上传的任意字节，C 字符串都存不了。

SDS 的解法看似简单：**加一个 len 字段**。但真正体现水平的是后面这些细节。

## 三、SDS 的结构：一个"变长头部"的教科书设计

先看 Redis 7.x 的 `sds.h`：

```c
struct __attribute__((__packed__)) sdshdr5 {
    unsigned char flags; /* 低 3 位存 type，高 5 位存长度 */
};
struct __attribute__((__packed__)) sdshdr8 {
    uint8_t len;         /* 已使用长度 */
    uint8_t alloc;       /* 分配的总长度（不含头部和 '\0'） */
    unsigned char flags; /* 低 3 位存头部类型 */
    char buf[];
};
struct __attribute__((__packed__)) sdshdr16 { uint16_t len, alloc; unsigned char flags; char buf[]; };
struct __attribute__((__packed__)) sdshdr32 { uint32_t len, alloc; unsigned char flags; char buf[]; };
struct __attribute__((__packed__)) sdshdr64 { uint64_t len, alloc; unsigned char flags; char buf[]; };
```

三个关键设计，每一条都值得展开：

**1. 五种头部，按字符串长度选型。**

```c
// sds.c — sdsReqType：根据长度选择最省内存的头部
static inline char sdsReqType(size_t string_size) {
    if (string_size < 1<<5)   return SDS_TYPE_5;   //  < 32 字节
    if (string_size < 1<<8)   return SDS_TYPE_8;   //  < 256 字节
    if (string_size < 1<<16)  return SDS_TYPE_16;
    if (string_size < 1LL<<32) return SDS_TYPE_32;
    return SDS_TYPE_64;
}
```

一个 10 字节的短 key，头部只花 1 个字节（sdshdr5 的 flags 同时装下类型和长度）。Redis 里海量的短 key——session、计数器、分布式锁——如果每个都用 8 字节的 `uint64_t len` + `uint64_t alloc`，内存在亿级 key 下会多出几十 GB。**这不是炫技，这是在集群内存账单上真金白银的省钱。**

**2. `__attribute__((__packed__))` 取消字节对齐。**

没有 packed，`uint16_t` 会强制 2 字节对齐、`uint32_t` 强制 4 字节对齐，结构体内部出现空洞。Redis 每个头部都紧凑排列，代价是 CPU 访问可能多一次内存读取，但换来的是内存占用严格可控。**在"CPU 换内存"这个取舍上，Redis 永远选内存**——因为它是内存数据库，内存就是它的主营业务成本。

**3. `flags` 低 3 位存类型 + `char buf[]` 柔性数组。**

类型存在 flags 里，意味着拿到任何一个 `sds` 指针，都能通过 `s[-1]` 反查出头部类型，进而找到 len 和 alloc：

```c
static inline size_t sdslen(const sds s) {
    unsigned char flags = s[-1];
    switch(flags&SDS_TYPE_MASK) {
        case SDS_TYPE_5: return SDS_TYPE_5_LEN(flags);
        // ... 8/16/32/64 分别强转头部后取 len
    }
}
```

对外暴露的 `sds` 就是 `char*`——**上层代码（t_string、t_hash 等）可以直接当 C 字符串用，头部完全透明**。这是很好的封装范例：API 面向前端用户保持简单，复杂度全部收在类型系统内部。

## 四、空间预分配与惰性释放：摊销 O(1) 的-append-

追加重分配是字符串最常见的写路径。看 `sdscatlen`：

```c
sds sdscatlen(sds s, const void *t, size_t len) {
    size_t curlen = sdslen(s);
    s = sdsMakeRoomFor(s, len);   // 关键：确保空间够
    memcpy(s+curlen, t, len);
    sdssetlen(s, curlen+len);
    s[curlen+len] = '\0';
    return s;
}
```

`sdsMakeRoomFor` 里的扩容策略：

```c
if (newlen < SDS_MAX_PREALLOC)   /* 1MB */
    newlen *= 2;                  // 小字符串：翻倍
else
    newlen += SDS_MAX_PREALLOC;   // 大字符串：每次多给 1MB
```

这就是标准的**摊销分析**：小于 1MB 时翻倍扩容，连续 N 次 append 的总代价摊到每次是 O(1)；超过 1MB 后改为线性增长（+1MB），防止翻倍造成内存浪费——一个 100MB 的 value 翻倍就多占 100MB，这在内存数据库里是灾难。

注意 `else` 分支还有一个容易被忽略的细节：扩容后会尝试 `s_alloc = realloc` 原地扩展，不够时才换新块，并把旧指针交给调用方——Redis 在每个可能失败的重分配点都有返回值检查，`zmalloc` 系列失败直接 abort。**底层基础设施 fail-fast，上层业务才有可预测的行为**，这是我认为值得每个做中间件的人学习的一课。

删除侧对应的是惰性释放：`sdstrim`、`sdsclear` 只改 `len`，不缩容，腾出的空间留给下次写入。代价是短时间内存偏大，收益是避免了频繁 realloc。Redis 甚至提供 `OBJ_ENCODING_EMBSTR` 超过 44 字节转 raw 的阈值（基于 robj 16B + sdshdr8 头 3B + buf，凑成一次 jemalloc 的 64B 分配），可见这种权衡做到了 jemalloc 的 size class 粒度。

## 五、二进制安全是怎么"顺手"实现的

SDS 完全不依赖 `\0` 判断结束——判断长度永远读 `len` 字段。`\0` 只是保留在 buf 末尾，目的是让 SDS 可以直接传给 `printf`、`strcmp` 等 C 函数。

所以 `SET key "a\x00b"` 是合法的，`GET` 回来 len=3，字节完整。业务上我们序列化后的二进制 payload 直接丢进 Redis 不会截断。**一个好的底层设计，常常让上层的一堆"注意事项"直接消失**——判断约束在正确的抽象层被解决一次，而不是在每个调用点小心翼翼地防一遍。

## 六、架构师视角：SDS 给业务代码的三条启示

1. **为热点路径设计数据结构，而不是为通用性。** 五种头部、packed、柔性数组，全都是围绕"Redis 的字符串大多很短、append 很频繁"这两个前提做的。你的系统里如果也有一类高频小对象，值得做同样的选型压缩，而不是一律上大而全的结构。
2. **摊销思想比单次最优更重要。** 翻倍扩容 + 1MB 上限，本质是把 N 次操作的总成本控制在 O(N)，同时给最坏情况封顶。连接池、缓冲区、批量写入，都是同一个模式的变体。
3. **封装要"对上透明、对下复杂"。** 对外就是 `char*`，调用方零心智负担；头部管理、类型分发全部内化。反例是那种 API 返回一个 struct，逼着每个调用方理解内部字段的设计。

## 七、系列预告

SDS 只是入口。下一篇我们讲 `dict`——Redis 的字典为什么用**渐进式 rehash** 而不是一次性搬表，这是面试高频题，也是理解 Redis"单线程也能扛住高吞吐"的关键一环。之后按顺序走：跳表（zset 的排序实现）→ 对象系统与编码转换 → 事件循环（ae.c）→ RDB/AOF 持久化 → 主从复制。

建议跟读方式：clone redis 源码，每个主题对照 `src/` 下对应文件读一遍本文，再自己 gdb 单步走一次写路径。源码这个东西，看十遍不如跟一遍。
