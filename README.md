# 游戏工具箱

一个可自托管的后台工具，包含游戏请求管理、物品目录、存档编辑和每日签到。生产环境由同一个 Node.js 服务提供静态页面、API、WebSocket 和后台调度，无需单独部署数据库、Redis 或外部签到服务。

## 功能

| 模块 | 用途 |
| --- | --- |
| 游戏控制台 | 管理游戏及请求模板、提交游戏后台请求、按游戏和日期查看批次与逐条发送结果。仅用于有权限操作的服务。 |
| 物品目录 | 查询、定位、编辑物品，支持批量导入预览与确认。首次启动会读取内置目录。 |
| 存档编辑 | 支持《大侠立志传》和《下一站江湖 2》存档；修改前请保留原始存档。 |
| 每日签到 | 支持老王论坛、FNAT、司机社、万能福利吧、VR魔趣网、百变小樱、VR玩吧和[库库 AI](server/checkin/README.md#库库-ai)。各站点可独立配置认证、时间、[自动重试](server/checkin/README.md#签到自动重试)与代理；可在后台配置 [微信和邮件通知](server/checkin/README.md#签到消息通知)。 |
| 后台维护 | 单管理员初始化、登录与会话管理；Docker 部署另支持网页更新和重启。 |

## 技术栈与开源组件

下表说明本项目如何使用各上游组件。JavaScript 解析版本见 pnpm-lock.yaml，容器与 Python 依赖见 docker/Dockerfile。

| 层次 | 组件 | 在本项目中的用途 |
| --- | --- | --- |
| 前端 | [Vue 3](https://vuejs.org/)、[Vue Router](https://router.vuejs.org/)、[Element Plus](https://element-plus.org/) 与 @element-plus/icons-vue | 单文件组件、Hash 路由、登录守卫，以及表单、表格、对话框和图标。 |
| 构建 | [Vite](https://vite.dev/) 与 Vue 插件、[TypeScript](https://www.typescriptlang.org/)、vue-tsc、[Sass](https://sass-lang.com/)、[pnpm](https://pnpm.io/) | 开发服务器与代理、Vue 类型检查、SCSS、主应用与弹窗双入口构建、依赖锁定。 |
| 前端工具 | [Lodash](https://lodash.com/) | 存档和游戏请求配置的数据处理。 |
| 服务端 | [Node.js 24](https://nodejs.org/)、[Koa](https://koajs.com/)、koa-router、koa-body、koa-static、[ws](https://github.com/websockets/ws) | HTTP 中间件、API 路由、JSON 与文件上传、静态资源、WebSocket 执行反馈。 |
| 网络 | [Axios](https://axios-http.com/)、qs、[https-proxy-agent](https://github.com/TooTallNate/proxy-agents) | 前端 API、游戏和部分签到请求、查询参数序列化、可选代理连接。 |
| 数据与认证 | [SQLite](https://sqlite.org/)（Node 内置 node:sqlite）、node:crypto | 管理员、会话、游戏、物品、通知配置及队列、逐次签到和游戏发送历史；管理员密码用 scrypt 和随机盐派生哈希。签到凭据、每日状态快照和防重锁仍使用文件。 |
| 消息通知 | [Nodemailer](https://nodemailer.com/)、Node 内置 fetch | SMTP 邮件和微信推送（Server酱 Turbo）独立配置、测试和重试。通知凭据以 AES-256-GCM 加密存储。 |
| 签到 | [wreq-js](https://github.com/sqdshguy/wreq-js)、[Sharp](https://sharp.pixelplumbing.com/)、[PycURL](https://pycurl.io/)、[PyPasser](https://pypi.org/project/PyPasser/) | 针对不同站点的 HTTP 传输和图像处理；Python 只用于指定路径，不需要常驻浏览器进程。 |
| 部署与更新 | [Docker](https://www.docker.com/)、[PM2](https://pm2.io/)、[compressing](https://github.com/node-modules/compressing) | 封装运行环境、管理服务进程、生成和解包 ZIP。运行镜像组合 Node Alpine 和 a76yyyy/pycurl 基础镜像。 |
| 维护 | node:test、ESLint、Prettier | 离线回归测试、代码检查和格式化。 |

本仓库未提供独立的 LICENSE 文件；上游组件的开源许可不等于本仓库代码、游戏数据或第三方素材的再发布许可。

## 目录

| 路径 | 用途 |
| --- | --- |
| `src/` | Vue 页面、组件、路由和后台 API 客户端。 |
| `index.html`、`checkin-credential.html` | 主应用和从浏览器获取 Cookie/Token 的通用凭据助手入口。 |
| `chrome-extension/` | 第一方 Chrome Manifest V3 签到凭据助手，可直接以未打包扩展加载。 |
| `public/items/`、`public/db1_parsed.json` | 内置物品目录和存档编辑器读取的数据。 |
| `node/` | 生成 db1_parsed.json 的源数据和脚本，不参与服务启动。 |
| `server/` | Koa 入口、游戏与物品模块，以及 admin、checkin、update 子模块。 |
| `docker/` | Dockerfile、PM2 配置和容器更新冒烟脚本。 |
| `server/dist/`、`server/data/` | 分别是构建产物和本地持久化目录，不提交 Git。 |

## 本地开发

使用 **Node.js 24.x** 和 **pnpm 10.28.0**。以下命令无需全局安装 pnpm：

~~~sh
npx --yes pnpm@10.28.0 install --frozen-lockfile
~~~

从仓库根目录分别在两个终端执行：

~~~sh
npx --yes pnpm@10.28.0 run node:dev
~~~

~~~sh
npx --yes pnpm@10.28.0 run dev
~~~

打开 Vite 打印的地址，默认 `http://127.0.0.1:5173`。开发服务器将 API、部分更新路径和 `/ws` 转发给 `127.0.0.1:3000`。若调整 `GAME_REQ_PORT`，两个进程均需设为同一端口。可选 Python 安装见 [签到说明](server/checkin/README.md#可选-python-依赖)。

### 本地生产模式

从仓库根目录运行（PowerShell）：

~~~powershell
npx --yes pnpm@10.28.0 run build-only
$env:GAME_REQ_HOST = '127.0.0.1'
$env:GAME_REQ_STATIC_DIR = (Resolve-Path ./server/dist).Path
$env:NODE_ENV = 'production'
node server/server.js
~~~

访问 `http://127.0.0.1:3000`。直接运行 Node 不启用网页更新。若需进程保活，可用 `server/ecosystem.config.cjs` 启动 PM2，其工作目录为 `server/`。

## Docker 部署

先生成 `server/dist`，再从仓库根目录构建。以下示例用 POSIX Shell，默认仅向宿主机本机开放：

~~~sh
npx --yes pnpm@10.28.0 run build-only
docker build -f docker/Dockerfile -t game-req:local .
docker volume create game-req-data
docker run -d --name game-req --restart unless-stopped -p 127.0.0.1:3000:3000 -v game-req-data:/opt/server/data game-req:local
~~~

容器通过 PM2 运行主服务和更新进程。访问 `http://127.0.0.1:3000` 进行初始化。远程部署时先通过 SSH 转发或受限网络初始化，再开放访问。构建、冒烟与发布见 [Docker 镜像发布](docs/docker-image-release.md)。

### 管理员与 HTTPS

- **首次初始化**：登录页检测到空库后提供创建表单。只支持一个管理员，没有默认用户名或密码。不要把未初始化的实例暴露在公网。
- **密码重置**：脚本从标准输入读取新密码并撤销旧会话。Bash 示例：`read -rs NEW_PASSWORD; printf '%s' "$NEW_PASSWORD" | node server/admin/reset-password.js; unset NEW_PASSWORD`。Docker 中把同样的输入管道传给 `docker exec -i game-req node /opt/server/runtime/admin/reset-password.js`。若本地设置了 `GAME_REQ_DATA_DIR`，重置时也需使用同一目录。
- **HTTPS**：推荐由反向代理提供 TLS 并转发 WebSocket。只有后端无法绕过可信反代直接访问时才设置 `GAME_REQ_TRUST_PROXY=1`；反代应覆盖转发头并传递正确的原始 Host 和协议。若由 Node 直接提供 HTTPS，在生产模式设置 `GAME_REQ_TLS_DIR`，指向存有 `privkey.pem` 和 `fullchain.pem` 的私有目录；容器部署时只读挂载。此前依赖内置证书的部署需改为外部挂载或反代。
- **凭据**：数据目录不是加密密钥库。不要共享站点密码、Cookie、代理配置与备份。曾提交的私钥从工作树删除后仍存在于 Git 历史；若还在使用，应更换密钥和证书，并按签发机构流程撤销旧证书。

### 配置与数据

| 环境变量 | 默认及用途 |
| --- | --- |
| `GAME_REQ_HOST`、`GAME_REQ_PORT` | 后端默认监听未指定地址和 3000；node:dev 绑定 127.0.0.1。容器内保持默认端口，外部端口通过端口映射调整。 |
| `GAME_REQ_STATIC_DIR` | 默认为相对工作目录的 ./dist；从仓库根目录直接启动时指向 server/dist。 |
| `GAME_REQ_DATA_DIR` | 本地 server/data，容器 /opt/server/data。包含 app.db（管理员、会话、通知配置与队列、签到尝试、游戏发送批次与明细、更新与重启日志）、items.db（游戏与物品）和配置通知后生成的 checkin-mail.key、checkin-wechat.key。 |
| `CHECKIN_DATA_DIR` | 默认为业务数据目录下的 checkin/；保存各站点配置和凭据、每日状态快照与锁。 |
| `GAME_REQ_TLS_DIR`、`GAME_REQ_TRUST_PROXY` | 分别用于生产模式下直接 HTTPS 与可信反代识别。 |
| `FNAT_PYTHON`、`CHECKIN_PYCURL_PYTHON` | 两种可选签到路径的 Python 解释器。 |

迁移前先停止服务，备份完整数据目录（含存在的 SQLite WAL 文件与签到锁）；独立签到目录也需一并备份。不要让两个实例同时执行同一账号的计划。镜像与发布包不能代替业务备份。

每次游戏发送生成一个批次，页面刷新或 WebSocket 重连时从 SQLite 补查。HTTP 有响应不代表发放成功，只有返回明确的成功或失败标志才标记为平台确认。服务中断后，尚未开始的请求显示为「未发送」，正在发送的请求显示为「结果待确认」，不会自动重放。历史保留 90 天（从批次结束起）；账号脱敏，不记录原始参数、响应正文或凭据。旧版仅在浏览器显示的日志无法补回。

## 测试、更新与回滚

~~~sh
npx --yes pnpm@10.28.0 test
npx --yes pnpm@10.28.0 run type-check
npx --yes pnpm@10.28.0 run build-only
npx --yes pnpm@10.28.0 run package:update
~~~

- `test` 使用模拟网络和临时数据，覆盖管理员认证、游戏、物品、签到、第一方 Chrome 扩展和更新包。不需要真实站点账号。可用 `checkin:test`、`extension:test`、`update:test` 分开验证。
- `build-only` 生成两个 HTML 入口及静态资源；`package:update` 生成 `server/dist.zip`（仅前端）和 `server/release.zip`（前端、Node 服务端和依赖清单）。`build` 是正式发版命令，会先修改 package.json 的版本号。
| 变更范围 | 更新方式 |
| --- | --- |
| 只改页面、样式、静态资源，不依赖新 API | 网页「前端更新」上传 `dist.zip`。 |
| Node 服务、现有运行环境可支持的生产依赖、SQLite 新表或迁移，以及依赖这些新 API 的页面 | 网页「服务端更新」上传 `release.zip`；容器内安装生产依赖，重启服务时自动执行数据库迁移。 |
| Node 或 Python 运行环境、Python 或系统依赖、PM2、容器启动器或更新进程 | 构建并替换 Docker 镜像；在非 Docker 部署中直接更新对应环境和程序。 |

服务端包只上传可信来源，更新流程不提供签名验证。更新失败时尝试回退代码；不会回退数据库、签到快照或游戏操作。网页更新不替换数据卷，也不修改镜像；重建容器会回到选用镜像自带的版本。

「服务更新」页的历史写入数据卷中的 `app.db`，刷新页面或重启服务后仍可查询。详情含操作编号、开始和结束时间、耗时、版本、更新包名称和大小，以及按时间排列的校验、依赖安装、文件切换、重启、健康检查与回退步骤（仅展示实际发生的步骤）。不会保存更新包内容、更新令牌或安装命令原始输出。

只上传 `release.zip` 可以启用历史页面和数据库，并补录当前容器尚存的更新状态快照；旧快照只有当时记录的状态和时间，旧页面内存中已丢失的记录无法恢复。**要在主服务停机期间由更新进程直接写入数据卷、获得完整的过程步骤和可确认的手动重启结果，需替换为新版 Docker 镜像并继续挂载原数据卷。** 未记录恢复结果的旧版手动重启标记为「待确认」，不视为成功。
