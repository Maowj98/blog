---
aliases: ["/posts/vue-engineering/"]
title: "Vue 工程化：Vue Router、Pinia 与 Vite 实战"
linkTitle: "Vue 工程化"
framework: true
date: 2026-11-29 11:20:00
description: "Vue 3 官方全家桶实操：路由懒加载与导航守卫做权限、Pinia 取代 Vuex 的状态管理、Vite 构建优化与环境变量。"
categories: [Vue]
tags: [VueRouter, Pinia, Vite, 权限路由]
weight: 42
---


## 一、Vue Router 4：路由即配置

```js
const routes = [
  { path: '/', component: () => import('@/views/Home.vue') },   // 懒加载：首包瘦身关键
  { path: '/user/:id', name: 'user', component: User, props: true }, // props 解耦，组件直接声明 props 接收
  { path: '/admin', component: AdminLayout,
    children: [
      { path: 'users', component: () => import('@/views/admin/Users.vue') },
    ],
    meta: { requiresAuth: true, roles: ['admin'] } },
  { path: '/:pathMatch(.*)*', redirect: '/404' },
]
```

- **history 模式**需要 Nginx 配 `try_files $uri /index.html`，否则刷新 404；**hash 模式**免配置但 URL 带 `#`
- 动态路由：登录后按权限 `router.addRoute()` 注入菜单路由，退出时 `removeRoute`
- `router-view` 上套 `<KeepAlive :include="['ListView']">` 做页面缓存

### 导航守卫：权限标准姿势

```js
router.beforeEach(async (to) => {
  const user = useUserStore()
  if (!to.meta.requiresAuth) return true
  if (!user.token) return { name: 'login', query: { redirect: to.fullPath } }
  if (to.meta.roles && !to.meta.roles.includes(user.role)) return '/403'
  return true   // 返回 false 取消导航；可 await 异步检查
})
```

执行顺序：`beforeRouteLeave`（离开组件）→ 全局 beforeEach → `beforeRouteEnter`（进入组件，无 this）→ afterEach（只能做埋点，**不能取消导航**）。

组件内拿参数要响应变化：

```js
const route = useRoute()
watch(() => route.params.id, fetchDetail, { immediate: true })
```

## 二、Pinia：Vuex 之后的官方答案

Vuex 的痛点（mutations 冗余、store 单例拆分麻烦、TS 推断差）Pinia 全部解决：

```js
// stores/cart.js
import { defineStore } from 'pinia'

export const useCartStore = defineStore('cart', () => {   // setup 语法：和组件一样写组合式
  const items = ref([])
  const coupon = ref(null)

  const total = computed(() =>
    items.value.reduce((s, i) => s + i.price * i.qty, 0)
  )

  function add(goods, qty = 1) {
    const hit = items.value.find(i => i.id === goods.id)
    hit ? hit.qty += qty : items.value.push({ ...goods, qty })
  }
  async function checkout() { /* 请求、清车……action 即普通函数，天然支持 async */ }

  return { items, coupon, total, add, checkout }
})
```

组件中：

```js
const cart = useCartStore()
cart.add(goods)                    // 直接调用
storeToRefs(cart)                  // 解构 state/getters 保持响应
```

### 实战要点

- **持久化**：`pinia-plugin-persistedstate`，token/主题存 localStorage
- **模块拆分**：一个业务域一个 store，store 之间可互相 `use`
- **SSR**：Pinia 每请求创建实例，天然无状态串用问题
- **不可变更新**：state 修改只在 action 里做，组件不直接写 `store.items = []`（开启 devtool 时保持可追踪）

## 三、Vite：开发体验与构建

```js
// vite.config.js
export default defineConfig({
  plugins: [vue(), AutoImport({ imports: ['vue', 'vue-router'] })], // 自动导入 API
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    proxy: { '/api': { target: 'http://localhost:8080', changeOrigin: true } } // 开发跨域
  },
  build: {
    rollupOptions: {
      output: { manualChunks: { vue: ['vue', 'vue-router', 'pinia'] } } // 拆包：公共库 vendor
    }
  }
})
```

- 开发环境基于浏览器 ESM（冷启动秒开、HMR 快），生产用 Rollup 打包
- **环境变量**：`.env.production` 里 `VITE_API_BASE=https://api.xx.com`，代码中 `import.meta.env.VITE_API_BASE`——**只有 `VITE_` 前缀会注入**，密钥别放进去
- 部署产物 `dist/` 交给 Nginx 静态托管 + 上面的 history 回退规则

## 四、一个页面的完整数据流（串联）

```text
路由 /goods/:id
  → GoodsDetail.vue (props: id)
    → useGoodsDetail(id)   [composable：watch id → fetch]
      → goodsStore.load(id) [action → axios 拦截器统一报错]
        → state.goods (ref)
  → 模板渲染 → 库存不足 → cartStore.add(goods)
  → 下单 → checkout() → router.push({ name: 'order-result' })
```

分层原则：**Router 管导航权限、Pinia 管跨页状态、composable 管页面逻辑、组件管渲染**——各守其位，页面复杂度就线性可控。

## 小结

- 路由三件事：懒加载（性能）、守卫（权限）、props（解耦）
- Pinia 用 setup 写法后，store 就是「共享的 composable」，学习成本≈0
- Vite 的 env 前缀和 history 回退是两个最容易踩的部署坑