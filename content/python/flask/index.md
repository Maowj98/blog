---
aliases: ["/posts/flask/"]
title: "Flask 轻量之道：路由、蓝图、上下文与扩展生态"
linkTitle: "Flask"
framework: true
date: 2026-11-29 10:40:00
description: "理解 Flask「微框架」的设计哲学：请求上下文魔法、蓝图工程化组织、钩子体系，以及 SQLAlchemy 与项目分层实践。"
categories: [Python]
tags: [Flask, SQLAlchemy, 蓝图, 请求上下文]
weight: 22
---


## 一、Flask 的「微」哲学

Flask 核心只做两件事：**Werkzeug 处理 HTTP 请求分发 + Jinja2 渲染模板**，其余（ORM、表单验证、上传）全靠扩展。对比 Django「电池全含」，Flask 给你自由，也考验你的工程能力。

最小应用六行：

```python
from flask import Flask, jsonify, request

app = Flask(__name__)

@app.get("/ping")
def ping():
    return jsonify(msg="pong", echo=request.args.get("q"))
```

## 二、路由与视图函数

```python
@app.route("/users/<int:user_id>/posts/<slug:article>")
def user_post(user_id, article):
    ...
```

- 转换器：`<int:>`、`<float:>`、`<path:>`（含斜杠）、`<uuid:>`、`<slug:>`（需自定义）
- **endpoint** 默认为函数名，全局唯一；重名直接报错，蓝图可加命名空间解决
- `url_for("user_post", user_id=1, article="hello")` 生成 URL，**永远不要手拼路径**（改路由会全线崩）
- 视图返回：str → HTML；dict/list → JSON（Flask 2.2+ 自动 application/json）；tuple `(body, status, headers)`；Response 对象

## 三、请求上下文的「魔法」

```python
@app.get("/me")
def me():
    print(request.path)      # 为什么函数级能用 request？
```

`request` 是 **LocalProxy（局部线程/协程代理）**，指向当前请求栈顶的真实 Request 对象。背后是 werkzeug 的 ContextLocals + `before_request` 压栈。要点：

1. **不能在请求外访问 `request` / `g`**（Working Outside of Application Request Context 报错）
2. **异步视图里传递 request 给子任务要小心**，后台线程没有上下文，用 `copy_current_request_context` 或显式传参
3. `g` 是「一次请求内的全局变量袋」，放用户信息、DB 连接，请求结束自动销毁

### 钩子体系（执行顺序）

```text
before_request → 视图函数 → after_request → teardown_request
errorhandler(4xx/5xx) 随时插队
```

典型用法：`before_request` 鉴权解析 JWT 存入 `g.user`；`teardown_appcontext` 里关闭数据库会话。

## 四、蓝图：没有它 Flask 项目会失控

```text
app/
├── extensions.py     # db = SQLAlchemy(); migrate = Migrate(); jwt = JWTManager()
├── __init__.py       # create_app 工厂函数
├── users/
│   ├── routes.py     # bp = Blueprint("users", __name__, url_prefix="/api/users")
│   └── service.py
└── articles/
    ├── routes.py
    └── service.py
```

```python
# extensions.py —— 空实例，避免循环导入
from flask_sqlalchemy import SQLAlchemy
db = SQLAlchemy()

# users/routes.py
from flask import Blueprint, jsonify, g
bp = Blueprint("users", __name__, url_prefix="/api/users")

@bp.get("/<int:uid>")
def get_user(uid):
    user = User.query.get_or_404(uid)
    return jsonify(id=user.id, name=user.name)

# app/__init__.py —— 应用工厂
def create_app(config_name="default"):
    app = Flask(__name__)
    app.config.from_object(config[config_name])
    db.init_app(app)                       # 扩展延迟绑定
    app.register_blueprint(users_bp)
    app.register_blueprint(articles_bp)
    return app
```

**应用工厂模式**是 Flask 工程化的核心：一个进程可造多个实例、测试时按环境注入配置、扩展在 `init_app` 阶段才绑定。

## 五、SQLAlchemy 快速上手

```python
from flask_sqlalchemy import SQLAlchemy
from sqlalchemy.orm import relationship

class Article(db.Model):
    __tablename__ = "article"
    id    = db.Column(db.Integer, primary_key=True)
    title = db.Column(db.String(200), index=True, nullable=False)
    uid   = db.Column(db.Integer, db.ForeignKey("user.id"))
    author = relationship("User", back_populates="articles", lazy="joined")

class User(db.Model):
    __tablename__ = "user"
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(64))
    articles = db.relationship("Article", back_populates="author")

# 查询
Article.query.filter(Article.uid == 1).order_by(Article.id.desc())\
       .limit(10).offset(0).all()

# 事务
try:
    db.session.add(a); db.session.commit()
except Exception:
    db.session.rollback(); raise
```

- Flask-SQLAlchemy 3.x 推荐声明式 `DeclarativeBase` 写法
- `lazy="joined"` 治 N+1（等价 Django `select_related`）
- 迁移用 **Flask-Migrate（Alembic）**：`flask db migrate -m "add article"` → `flask db upgrade`，同样进版本库

## 六、生产部署与选型建议

```bash
gunicorn -w 4 -k gthread --threads 2 -b 0.0.0.0:8000 "app:create_app()"
```

- 开发用 `flask run`，生产必须 WSGI 服务器（gunicorn/uWSGI），前面再挂 Nginx
- I/O 密集高并发场景上 **Quart**（async 版 Flask）或干脆 FastAPI
- **什么时候选 Flask**：小型服务/原型、需要完全掌控技术栈、团队有工程化能力；**什么时候选 Django**：CRUD 后台、要 Admin 面板、要全家桶快速交付

## 小结

- Flask 的简洁来自「只做请求分发 + 模板渲染」，扩展用 init_app 延迟绑定
- LocalProxy 上下文是魔法也是约束：`request`/`g` 只在请求内有效
- 蓝图 + 应用工厂是 Flask 项目从玩具到工程的分水岭
- ORM 的 N+1 解法与 Django 殊途同归：JOIN 预取或分步预载