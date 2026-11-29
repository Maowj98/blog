---
aliases: ["/posts/vue-core/"]
title: "Vue 3 核心：响应式原理、组合式 API 与组件通信"
linkTitle: "Vue 核心"
framework: true
date: 2026-11-29 11:10:00
description: "Vue 3 的立身之本：Proxy 响应式系统与 effect 依赖收集、ref/reactive 的选择、computed/watch 家族、组合式 API 逻辑复用与组件间通信全景。"
categories: [Vue]
tags: [Vue3, 响应式, 组合式API, 组件通信]
weight: 41
---


## 一、响应式：Vue 3 的心脏

Vue 2 用 `Object.defineProperty` 劫持属性，缺陷明显：新增删除属性侦测不到、数组索引/length 要打补丁。Vue 3 换用 **Proxy** 对整个对象下手：

```text
reactive(obj)
  → new Proxy(obj, { get: 追踪依赖, set: 触发更新, deleteProperty: 触发更新 })

effect(() => { 读取响应式数据 })
  get 拦截 → track(target, key)     把当前 effect 登记为依赖
  set 拦截 → trigger(target, key)   找到依赖它的 effect 重新执行
```

- `track/trigger` 靠一个全局的 **activeEffect 栈** 关联「谁在读」
- `ref` 是响应式的「最小单元」：`{ value: 值 }` 上挂一个带 get/set 的包装对象，所以模板外要 `.value`，模板内自动解包
- `reactive` 只能代理对象；解构会丢失响应性 → 需要断链时用 `toRefs`

### ref 还是 reactive？

```js
// 团队约定参考：
const count = ref(0)          // 基础类型、可能被整体替换 → ref
const state = reactive({      // 成组的表单/配置对象 → reactive
  form: { name: '', tags: [] }
})
```

实践建议：**统一用 ref** 心智负担最小（`userList.value = res.data` 整体替换依然响应，reactive 这么做会断链）。

## 二、computed 与 watch 家族

```js
const list = ref([{ n: 3 }, { n: 7 }])

const avg = computed(() =>                       // 缓存：依赖不变不重算
  list.value.reduce((s, i) => s + i.n, 0) / list.value.length
)

const plus10 = computed({                        // 可写 computed
  get: () => avg.value + 10,
  set: (v) => { list.value = [{ n: (v - 10) * list.value.length }] }
})

watch(avg, (now, prev) => { /* 值变化才跑 */ })  // 懒执行，可拿旧值
watchEffect(() => { document.title = `均值 ${avg.value}` }) // 立即执行，自动收集依赖

// 侦测 ref 数组内部变化
watch(list, fn, { deep: true })
// 只关心某个对象字段
watch(() => state.form.name, fn)
```

选择标准：**有返回值给模板用 → computed；副作用（请求/埋点/手动 DOM）→ watch**。`onCleanup`（watch 回调参数）可处理竞态：

```js
watch(url, async (u, _, onCleanup) => {
  const ctrl = new AbortController()
  onCleanup(() => ctrl.abort())   // url 再变化时中断上一次请求
  await fetch(u, { signal: ctrl.signal })
})
```

## 三、组合式 API：逻辑复用革命

Options API 的痛点：一个功能的代码散在 data/methods/watched 里；复用靠 mixin（命名冲突、来源不清）。组合式 API 用 **composable（组合函数）** 按关注点聚合：

```js
// composables/useMouse.js —— 一个功能一个文件，可测试可复用
import { ref, onMounted, onUnmounted } from 'vue'

export function useMouse() {
  const x = ref(0), y = ref(0)
  const update = (e) => { x.value = e.pageX; y.value = e.pageY }
  onMounted(() => window.addEventListener('mousemove', update))
  onUnmounted(() => window.removeEventListener('mousemove', update)) // ★ 生命周期钩子只在 setup 里同步注册有效
  return { x, y }
}
```

```vue
<script setup>
import { useMouse } from '@/composables/useMouse'
const { x, y } = useMouse()
</script>
```

`<script setup>` 语法糖：无需 return、import 即组件、`defineProps/defineEmits/defineExpose` 编译宏。

## 四、组件通信全景图

| 场景 | 方案 |
|---|---|
| 父 → 子 | `defineProps`（单向数据流，子改 prop 是反模式） |
| 子 → 父 | `defineEmits` 自定义事件 |
| 父 ↔ 子双向 | `defineModel()`（3.4+，v-model 语法糖） |
| 穿透层级 | `provide / inject`（配 ` InjectionKey` 类型；内部用 reactive 保持响应） |
| 任意组件 | **Pinia** 状态库（见下一篇） |
| 拿子组件实例 | `ref` + `defineExpose`（最后手段，破坏封装） |

```vue
<!-- 子 -->
<script setup>
const count = defineModel({ type: Number, default: 0 })
</script>
<template><button @click="count++">{{ count }}</button></template>

<!-- 父 -->
<Child v-model:count="total" />
```

## 五、模板机制与渲染要点

- 模板编译为 render 函数（`v-once`/静态提升让 diff 只比动态部分）
- **key 的意义**：`v-for` 用稳定唯一 key（id），不要用 index——否则插入/删除时 DOM 复用错位、状态串号
- `v-if` 惰性渲染销毁重建（切换成本高、初始成本低）；`v-show` 只切 CSS（初始都渲染）。频繁切换用 `v-show`，条件少变用 `v-if`
- `nextTick`：数据改动 → DOM 更新是异步批量的，需要读更新后 DOM 时 `await nextTick()`
- `KeepAlive` 缓存组件实例（列表→详情→返回列表保留滚动位置），配 `include` 与 `onActivated/onDeactivated`

## 小结

- 响应式 = Proxy 拦截 + effect 依赖图，理解这一句，ref/reactive/computed/watch 全是推论
- 组合式 API 的本质是「用函数组织逻辑」，composable 命名以 use 开头已成社区规范
- 通信方案按层级选，别一上来就全局 store——那是最贵的方案