# Docker 镜像构建与发布

以下命令从仓库根目录运行，需要 Node.js 24、pnpm 10.28.0 和支持 BuildKit 的 Docker。没有本地 Docker 时，可在具备 Docker 的受信构建主机或 CI 中运行同一流程，无需将服务器地址、SSH 账号或登录信息写入仓库。

## 验证与构建

~~~sh
npx --yes pnpm@10.28.0 install --frozen-lockfile
npx --yes pnpm@10.28.0 test
npx --yes pnpm@10.28.0 run type-check
npx --yes pnpm@10.28.0 run build-only
npx --yes pnpm@10.28.0 run package:update
~~~

`build-only` 不改变版本号。发布前核对 Git 状态和 `package.json` 版本，不复用已发布的版本号。`pnpm run build` 会自动增加版本号，再检查、构建和打包。Dockerfile 直接复制 `server/dist`，因此必须使用本次构建的产物。

~~~sh
VERSION=$(node -p "require('./package.json').version")
IMAGE="game-req:$VERSION"
docker build -f docker/Dockerfile -t "$IMAGE" .
python3 docker/smoke-update.py "$IMAGE" --packages server
~~~

冒烟脚本用临时容器验证前端与服务端 ZIP 更新路径，不使用业务账号和数据。仓库的 `.dockerignore` 排除默认数据目录、日志和常见 TLS 凭据后缀；自定义凭据目录应放在构建上下文之外。跨机器构建建议在目标机器检出干净的发布版本后重新构建，不传输日常工作目录。

## 推送镜像

~~~sh
REPOSITORY='your-namespace/game-req'
docker login
docker tag "$IMAGE" "$REPOSITORY:$VERSION"
docker push "$REPOSITORY:$VERSION"
~~~

示例使用 Docker Hub，自建 registry 时请调整登录地址和仓库名。用交互输入或 CI 的密钥存储提供登录信息。部署时优先使用版本标签或镜像摘要，不依赖 `latest`。

## 部署、更新和回滚

- 运行示例见 [项目 README](../README.md#docker-部署)。把 `/opt/server/data` 挂到持久化存储；换容器前先停机备份，并保留上一版镜像的标签或摘要。
- 单改页面且不需要新 API 时上传 `dist.zip`；改 Node 服务或新增 SQLite 表时上传 `release.zip`。服务端 ZIP 的运行清单不带仓库的 `packageManager` 字段，容器用其内置 pnpm 按生产锁文件安装依赖。主服务启动时事务化执行未应用的编号迁移，本次新增三张历史表不需要更换镜像。
- 更新进程切换程序文件后检查主服务，失败时尝试自动回退程序；不会修改镜像、替换数据卷或回退数据库迁移。发布前先备份，优先使用兼容旧程序的增量迁移。
- Dockerfile、Node/Python 运行时、系统或 Python 依赖、PM2 配置、容器启动器或更新进程变更时，应构建并替换镜像。可通过 `docker logs --tail 100 game-req` 和后台查看状态。重建容器会丢弃容器内的 ZIP 更新，数据卷保留；数据回退需使用相容版本或独立备份。
- 反向代理需要支持 WebSocket，并为 ZIP 上传保留足够请求体上限（应用允许最大 32 MiB 的单个 ZIP，另需容纳 multipart 开销）。直接由应用处理 TLS 时，只读挂载证书目录，不将证书打入镜像。
