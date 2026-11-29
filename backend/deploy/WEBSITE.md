# vedio.vip 网站接入与前端随部署更新

2026-11-03：备案已通过；1Panel站点与SSL已创建，真实宿主目录为/opt/1panel/www/sites/vedio.vip/index。容器已挂载/opt/1panel/www为/www；API在宿主127.0.0.1:8000，OpenResty为host网络。正式域名ready已验证成功。线上仍为5fa92bc旧SPA版本，本地管理系统等业务修改尚未提交，不等于已经上线。

## 前端发布机制

部署辅助程序增加publish_frontend：仅把manifest中已校验的frontend/dist文件复制到站点内.videohub-releases/版本目录。SSL、Nginx配置、backend.env和私有存储不受影响。不向容器增加挂载，不把index链接到容器看不到的/opt/videohub。

首次将1Panel的index目录保留为站点下.videohub-initial-index-编号，再建立index相对链接。首次转换有极短的目录切换间隙，后续符号链接替换为原子操作。每次后端就绪后发布前端；后端符合自动回退条件时同时恢复前端。已成功版本重复部署也会修复前端发布，而不重启或迁移数据库。

为已打开页面保留前版带哈希文件名的assets，累计上限128MiB，超过需人工检查清理。完整版本和初始目录也不自动删除，继续监控磁盘。源文件校验失败、非法链接或写入失败会使发布失败，而不会当成成功。

没有创建站点时保持原先仅暂存前端的行为。站点名称目前固定vedio.vip，根辅助程序需由管理员审阅安装，不从应用包自动自我更新。

## 一次性安装更新后的辅助程序

该脚本的改动需独立审查。当前分支还有大量业务改动，不能使用git add .将其一并部署。先提交部署相关文件并通过CI，再由管理员更新/usr/local/sbin/videohub-deploy（或重新执行已审阅的bootstrap）。之后可重跑当前已成功CI run的部署来启用站点链接，旧版本不需迁移或重启。

Mac项目根目录上传：

```sh
scp -i ~/.ssh/videohub_actions -o IdentitiesOnly=yes backend/deploy/deploy_release.py videohub-deploy@129.28.26.221:/home/videohub-deploy/bootstrap/deploy_release.py
```

服务器root安装：

```sh
install -o root -g root -m 0755 /home/videohub-deploy/bootstrap/deploy_release.py /usr/local/sbin/videohub-deploy
```

Nginx目前使用已部署旧SPA的路由回退。未来发布本地新预渲染页面版本时，需要一起审核其openresty-api.conf路由和上传规则，不能假定当前旧SPA配置已符合新版本SEO/404/上传行为。

## 验收

- 每次部署日志显示frontend published，Actions绿色不再只代表后端运行。
- readlink -f /opt/1panel/www/sites/vedio.vip/index指向同站点.videohub-releases下。
- https://vedio.vip/、/subscription及JS/CSS资源可获取；/api/v1/health/ready为200 JSON。
- 比较线上index.html和对应发布目录frontend/dist/index.html的SHA256；发布后保持一致。
- 新版本页面获取成功、旧哈希资源仍可读；符合条件的回退后页面与后端回到旧版本。

本地专项测试使用临时目录，不修改真实站点或调用AI。全量测试仍需在backend目录用uv run pytest执行。此变更没有新增HTTP接口或依赖。

## 工作台与首页性能验收（2026-11-29）

任务历史按页批量查询本人上传的文件信息，使用 `GET /api/v1/tasks` 的 `upload` 字段恢复工作台。列表仍可主动刷新，进行中的任务仍通过 SSE 更新。文稿页按需获取文稿，打开对应标签时才拉取总结、导图或问答。每页历史将上传、内容和任务的本地缓存各合并为最多一次写入。

后端使用已配置的开发环境启动。

```sh
cd backend
uv sync --locked
uv run alembic upgrade head
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

需要生成新任务记录时，在另一个终端的 `backend/` 目录运行 `uv run celery -A app.infrastructure.queue.celery_app:celery_app worker --pool=solo -c 1 --loglevel=info`。

在另一个终端构建同源前端。

```sh
cd frontend
pnpm install --frozen-lockfile
VITE_API_BASE_URL=/api/v1 pnpm build
```

用带 `headers-more` 模块的本地 OpenResty 托管 `frontend/dist`，在 `server` 块中纳入同目录的 `openresty-api.conf` 并执行配置检查。用于开发联调时，也可在前端运行 `pnpm dev`。

Swagger 地址为 `http://127.0.0.1:8000/docs`。用登录测试账号的凭证查询 `GET /api/v1/tasks`，确认本人上传任务有 `upload` 元数据。也可用以下命令检查。打开浏览器网络面板，验证进入工作台只拉取一页任务，随后按标签加载各自的结果。

```sh
curl -fsS --max-time 5 http://127.0.0.1:8000/api/v1/health/ready
curl -fsS --max-time 5 -H "Authorization: Bearer $VIDEOHUB_ACCESS_TOKEN" \
  'http://127.0.0.1:8000/api/v1/tasks?limit=20&offset=0'
```

将 `VIDEOHUB_WEB_ORIGIN` 设为本地 OpenResty 地址，`VIDEOHUB_ASSET_PATH` 设为构建输出中实际的 `/assets/...` JS 或 CSS 路径。HTML 应返回 `Cache-Control: no-cache`，带哈希的资源应返回 `public, max-age=31536000, immutable`。带 ETag 的条件请求返回 304 并保留对应缓存头。缺失的带哈希资源应返回 404，且无 `immutable`。

```sh
curl -sSI --max-time 5 "$VIDEOHUB_WEB_ORIGIN/"
curl -sSI --max-time 5 "$VIDEOHUB_WEB_ORIGIN$VIDEOHUB_ASSET_PATH"
curl -sSI --max-time 5 "$VIDEOHUB_WEB_ORIGIN/assets/missing-deadbeef.js"
```

本地 Chrome 使用生产包验证。390px 视口在 1× 和 2× 像素密度下都只请求一张首图，实际图片体积分别为 16,310 和 27,626 字节，原图为 101,046 字节。桌面工作台导入表单可用后才请求 GPU 动画资源，开启减少动态效果时请求数为零。20 条模拟任务的首屏历史只发 1 次列表请求，任务和上传详情请求均为零。总结、导图和问答分别在打开对应标签时请求一次。另用真实本地 PostgreSQL、Redis 和 FastAPI 验证了 Swagger、就绪检查和上传归属过滤。

生产发布使用 `main` 的 CI 产物。应用发布与 1Panel 的 OpenResty 配置分别生效。更新站点缓存配置后，用上述条件请求复验。

本轮修改文件

- 后端 `app/modules/tasks/history.py`、`app/modules/uploads/repository.py`、`tests/test_history_and_security.py`。
- 代理 `deploy/openresty-api.conf` 及本文档。
- 前端 `src/stores/{workspace,uploads}.ts`、`src/types/api.ts`、`src/hooks/useWorkspaceResults.ts`、`src/views/VideoWorkspaceView.tsx`、`src/components/{VideoQuestions,HeroBackground}.tsx`。
- 首页 `src/marketing/LandingHero.tsx`、`public/media/landing/hero-composite-meditation-{640,960,1280}.webp`、`build/verify-public.mjs`。
- 前端测试 `src/tests/{workspace.test.ts,uploads.test.ts,workspaceResults.test.tsx,reactApp.test.tsx}`。
