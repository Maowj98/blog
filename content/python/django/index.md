---
aliases: ["/posts/django/"]
title: "Django 全栈：MTV 架构、ORM 与 DRF 接口开发"
linkTitle: "Django"
framework: true
date: 2026-11-29 10:30:00
description: "梳理 Django 的 MTV 请求生命周期、ORM 核心用法与 N+1 优化、中间件机制，以及用 DRF 快速构建 RESTful API 的标准姿势。"
categories: [Python]
tags: [Django, DRF, ORM, MTV]
weight: 21
---


## 一、MTV：Django 的骨架

Django 的 MTV = **Model（数据）+ Template（展示）+ View（逻辑）**，本质是 MVC 的变体（Controller 由框架的 URL 分发器承担）。

一个请求的完整生命周期：

```text
WSGI/ASGI 服务器 → 中间件（process_request，从外到内）
  → URLconf 路由匹配（urls.py 按顺序找第一个命中的 path）
    → View / 类视图 dispatch
      → Model 查询数据库
      → Template 渲染（或直接返回 JSON）
    → 中间件（process_response，从内到外）
  → HttpResponse 返回
```

```python
# urls.py
urlpatterns = [
    path("articles/<int:pk>/", ArticleDetail.as_view(), name="article-detail"),
]

# views.py
class ArticleDetail(View):
    def get(self, request, pk):
        article = Article.objects.filter(pk=pk, status="pub").first()
        if not article:
            return JsonResponse({"error": "not found"}, status=404)
        return JsonResponse({"title": article.title, "body": article.body})
```

## 二、Model 与 ORM：写 Python 不写 SQL

```python
class Article(models.Model):
    STATUS = [("draft", "草稿"), ("pub", "已发布")]
    title      = models.CharField(max_length=200, db_index=True)
    author     = models.ForeignKey(User, on_delete=models.CASCADE,
                                   related_name="articles")
    category   = models.ForeignKey("Category", null=True, on_delete=models.SET_NULL)
    status     = models.CharField(max_length=8, choices=STATUS, default="draft")
    view_count = models.PositiveIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]               # 默认排序
        indexes = [models.Index(fields=["status", "-created_at"])]
```

字段 → 列，Model → 表，Manager（`objects`）→ 查询入口。`makemigrations` 生成迁移文件，`migrate` 落库——**迁移文件要进版本库**，这是团队协作的基础。

### QuerySet 三大特性（高频坑）

1. **惰性求值**：`Article.objects.filter(...)` 不执行 SQL，遍历/切片/`len()` 时才查库
2. **可复用可链式**：连续 filter 不会多次查库（未执行前只是条件累积）
3. **缓存结果**：同一个 QuerySet 第二次遍历不再查库——但**新的 QuerySet 会重查**

### N+1 问题与优化

```python
# ❌ 循环里逐条取外键 → 1 + N 次查询
for a in Article.objects.all():
    print(a.author.username)

# ✅ 只取需要的外键列，1 次查询
for a in Article.objects.values("title", "author__username"):
    print(a["author__username"])

# select_related：外键/一对一，SQL 用 JOIN 一次带出
Article.objects.select_related("author", "category")

# prefetch_related：多对多/反关联，两次查询 + Python 拼接
Article.objects.prefetch_related("tags")
```

其他常用武器：`only()/defer()` 裁剪字段、`iterator()` 大表流式读取防内存爆、`bulk_create()` 批量插入、`F()` 表达式原子自增（`view_count=F("view_count")+1` 避免读改写竞态）、`select_for_update()` 行锁。

## 三、信号、中间件与装饰器

**中间件**适合全站横切（日志、鉴权、CORS、响应头）：

```python
class RequestIDMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        request.request_id = uuid4().hex[:12]
        response = self.get_response(request)
        response["X-Request-ID"] = request.request_id
        return response
```

**信号（Signal）** 用于解耦「模型保存后要干点别的」，如 `post_save` 生成缓存。但信号是隐式调用，**用多了排查困难**，团队内建议约定：核心流程显式调用，附属逻辑才用信号。

## 四、DRF：REST API 的标准答案

Serializer + ViewSet + Router 三板斧：

```python
class ArticleSerializer(serializers.ModelSerializer):
    author_name = serializers.CharField(source="author.username", read_only=True)

    class Meta:
        model = Article
        fields = ["id", "title", "status", "author_name", "created_at"]
        read_only_fields = ["created_at"]


class ArticleViewSet(viewsets.ModelViewSet):
    serializer_class = ArticleSerializer
    permission_classes = [IsAuthenticated]
    filter_backends = [DjangoFilterBackend, SearchFilter, OrderingFilter]
    filterset_fields = ["status", "category"]
    search_fields = ["^title"]
    ordering_fields = ["created_at", "view_count"]

    def get_queryset(self):
        qs = Article.objects.select_related("author").all()
        if self.action != "retrieve":          # 列表不返回正文
            qs = qs.defer("body")
        return qs
```

```python
router = DefaultRouter()
router.register("articles", ArticleViewSet, basename="article")
urlpatterns = router.urls
```

一次定义即得到列表/创建/详情/更新/删除五个接口，自带分页、限流（`DefaultThrottle`）、 browsable API。

### 实践清单

- 认证：Session（内部管理后台）→ JWT（`djangorestframework-simplejwt`，对外 App）
- 序列化器**分层**：读写分开（`CreateSerializer` 排除敏感字段），避免 mass assignment
- 接口幂等：POST 加唯一业务键 + 数据库唯一约束兜底
- 生产用 **gunicorn（同步）/ uvicorn（异步视图）** 替换 `runserver`，Nginx 反代，`DEBUG=False` + `ALLOWED_HOSTS`

## 小结

- MTV 的生命周期图是理解一切扩展点（中间件/信号）的地基
- ORM 的灵魂是 QuerySet 惰性求值；性能问题的 80% 是 N+1，先 `connection.queries` 或 django-debug-toolbar 定位
- DRF 用 Serializer 管边界、ViewSet 管动作、Router 管 URL，是「约定优于配置」的 Python 版