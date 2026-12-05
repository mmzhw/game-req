# 每日签到

配置入口：登录后台后从侧栏「每日签到」进入 `/#/checkin` 站点列表，再点击对应站点。现已接入老王论坛、FNAT 内网穿透、司机社、万能福利吧、VR魔趣网和 VR玩吧；每个站点都支持固定时间和每日随机两种计划。

每日任务由 Node.js 后台执行，不需要浏览器常开。各站点的账号、执行时间、开关、代理、凭据和执行记录均独立保存。司机社、万能福利吧和 VR玩吧使用 Cookie；VR魔趣网使用账号密码通过 HTTPS 换取短期 JWT，令牌只存在于单次执行内存中；FNAT 支持 Cookie 或账号密码两种方式。

FNAT 详情为 `/#/checkin/fnat`，默认使用 Cookie 模式：先在同一浏览器手动登录 FNAT，再通过 Cookie 插件获取 `PHPSESSID`。也可切换到账号密码模式，后台仅在会话缺失或过期时调用 PyPasser 完成 GeeTest v4 验证、登录并保存新会话。FNAT 当前会把 HTTPS 登录入口重定向到 HTTP，因此账号密码模式必须在页面明确确认风险后才能启用；密码只保存在签到数据目录，不通过状态接口返回。配置与记录位于签到数据目录下的 `fnat/`，不会覆盖老王论坛数据。

## 本地启动

使用 Node.js 24。原依赖目录由 pnpm 10 安装，首次安装请使用同一主版本；本机已经安装完毕：

~~~powershell
npx --yes pnpm@10.28.0 install
node node_modules/vite/bin/vite.js build
pm2 start server/ecosystem.config.cjs --only game-req-checkin-local
~~~

本地使用 FNAT 账号密码模式时还需 Python 3.9+ 和 PyPasser：

~~~powershell
python -m pip install "PyPasser[vision]==1.1.0"
$env:FNAT_PYTHON = "python"
~~~

Docker 镜像会安装固定版本的 Python 依赖并设置 `FNAT_PYTHON`，FNAT 的 Cookie 模式不调用 Python。镜像使用 `a76yyyy/pycurl:1.4.0` 网络基座。司机社使用与请求指纹匹配的普通 Chrome 标识；首次收到设置防护 Cookie 并跳回签到页的 403 时，会在同一会话刷新一次。明确的 Cloudflare 验证页会停止当前尝试，其他 HTTP 403 才进入 PycURL 兼容传输。本地需要使用该传输时，可用 `CHECKIN_PYCURL_PYTHON` 指定已安装 PycURL 的 Python。已配置代理时，连接失败不会改走直连。

本地进程名为 game-req-checkin-local，由 PM2 保持运行并在异常退出时重启。关闭配置页面或 Codex 不会主动停止该进程。电脑仍需保持开机和联网。查看与停止：

~~~powershell
pm2 logs game-req-checkin-local
pm2 restart game-req-checkin-local
pm2 stop game-req-checkin-local
~~~

本次已配置账号 mmzhw51，启用北京时间每天 08:00 执行。2026-11-23 的首次真实签到结果已导入为今日记录；下次计划为 2026-11-24 08:00。

## 更新 Cookie

直接复用 QD 签到平台的“获取 Cookies”辅助插件：

1. 在同一浏览器保持目标站点登录。
2. 右键获取 Cookie 插件，打开“选项”。在匹配地址中另起一行加入当前配置页的来源地址，本地是 http://localhost:3000。保留原有签到平台地址，保存选项。
3. 点击对应站点配置页的“从浏览器获取”，在独立窗口点击“获取 Cookie”，确认插件提示。成功后窗口自动关闭，回到原页点击“保存配置”。
4. 点击“检查登录态”可只读确认登录状态，不会签到。

司机社需要 `SgL6_2132_auth` 和 `SgL6_2132_saltkey`；万能福利吧需要同前缀的 `*_auth` 和 `*_saltkey`；VR玩吧需要 `wordpress_logged_in_*`。VR魔趣网不使用 Cookie 插件，直接在配置页保存账号和密码。插件通过 `data-toggle=get-cookie`、`data-site` 和 `cookieRaw` 消息对接。独立窗口不复用签到页的扩展监听；如果检测到扩展重复初始化，会阻止该次请求，可关闭窗口重试或在原页手动粘贴。配置页只接收本次打开的同源获取窗口的返回，并校验是否包含完整的登录 Cookie；Cookie 和密码输入框默认隐藏，后端状态接口不会返回凭据原文，留空保存会保留原登录信息。

首次验证时的站点浏览器标识已保存。日常更新 Cookie 不需要修改该标识。

## 执行与日志

时区固定为 Asia/Shanghai，不依赖运行主机的时区。开启当天已过执行时间时，从次日开始；若原本已开启，后台在计划时间后重启，会检查当天记录并补执行。每 10 秒检查一次计划。

- 固定时间：每天在所设时间执行，已有配置继续使用原来的固定时间。
- 每日随机：选择当天的起止时间，不能跨天。每个日期在该区间内有一个固定的随机分钟；重启、刷新或更新 Cookie 都不会重抽。当天占用执行名额后，无论结果如何，页面都会显示次日的计划。

每个账号每天先创建排他锁，再进行网络请求；最终签到 POST 前同步写入提交记录。并发、重启、失败和结果不明均不会自动重复提交。当日已有执行记录时，“立即签到”不可用。网络或验证失败会记录到页面，次日按计划继续。

执行记录的“平台请求”展示每一步的时间、耗时、HTTP 状态和错误码，以及最终签到提交的方法、脱敏地址和表单字段、实际响应状态、跳转地址和正文大小。可安全记录的纯文本显示有限长度的预览；HTML、其他非纯文本格式和可能包含凭据的内容不保存正文。Cookie、验证码和浏览器标识不写入诊断记录。支持复制诊断，旧记录只显示当时保存的信息。

后台正常运行时，关闭浏览器不会影响签到。明早可在“执行记录”查看定时执行结果、累计天数和最终提交次数。

## 数据与 Docker

默认数据目录为 server/data/checkin，包含 config.json、runs/ 和本地 PM2 日志。该目录已加入 Git 和 Docker 构建忽略规则。CHECKIN_DATA_DIR 环境变量可以指定其他持久化目录。

迁移到 Docker 时先运行 node node_modules/vite/bin/vite.js build，然后从项目根目录构建：

~~~sh
docker build -f docker/Dockerfile -t game-req .
docker run -d --name game-req --restart unless-stopped -p 127.0.0.1:3000:3000 \
  -v /your/game-req-data:/opt/server/data game-req
~~~

将本地 `server/data/checkin` 中的配置和执行记录私下迁移到挂载目录的 `checkin/` 子目录，保留当日锁和记录。「平台请求」里的诊断随 `runs/` 记录持久化，替换容器后继续可查。挂载目录包含登录凭据，勿提交或公开。切换时先停止旧实例，再启动新实例，避免两边同时签到。首次注册和管理员维护见 [部署说明](../../README.md)。

## 验证

pnpm run checkin:test 覆盖北京时间调度、跨进程与重启防重复、超时不重试、只读登录检查、凭据不回传及接口来源校验。pnpm run type-check 和 pnpm run build-only 检查前端。

验证码协议按已验证版本实现，不执行下载的 JavaScript。站点脚本版本变化、图片匹配不确定或页面结构异常时停止并记录原因。
