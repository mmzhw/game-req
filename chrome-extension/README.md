# 游戏工具箱签到凭据助手

该目录是可直接由 Chrome 加载的 Manifest V3 扩展，不依赖第三方签到平台，也不需要单独构建。

## 安装

1. 在 Chrome 打开 chrome://extensions/。
2. 打开右上角“开发者模式”。
3. 点击“加载已解压的扩展程序”，选择本目录 chrome-extension。
4. 打开游戏工具箱签到配置页，点击浏览器工具栏中的“签到凭据助手”，授权当前页面。

修改扩展文件后，需要回到 `chrome://extensions/` 点击该扩展的“重新加载”。工具箱来源授权按精确的协议、主机和端口保存。Chrome 的站点权限按主机授予，扩展仍会在后台再次核对精确来源。扩展存储只保存已授权来源，Cookie、Token 和浏览器标识不会写入扩展存储。

## 支持范围

| 站点 | 认证方式 | 插件行为 |
| --- | --- | --- |
| 老王论坛 | Cookie + 32 位浏览器标识 | 读取登录 Cookie；浏览器标识仍需手工填写 |
| FNAT | 账号密码 | 不读取密码，继续在工具箱中手工填写 |
| 司机社 | Cookie | 读取登录 Cookie |
| 万能福利吧 | Cookie | 读取登录 Cookie |
| VR魔趣网 | 账号密码 | 不读取密码，继续在工具箱中手工填写 |
| 百变小樱 | Web Storage Token | 读取已登录标签页中的 `localStorage.authorization` 或 `sessionStorage.authorization` |
| VR玩吧 | Cookie | 读取登录 Cookie |

百变小樱使用 sessionStorage 登录时，需要保留实际登录的标签页。若多个标签页存在不同 Token，插件会停止并要求只保留需要使用的登录标签页。

## 安全边界

- 插件只接受固定 provider，不接受页面传入任意网址或任意存储键。
- 目标站点权限固定写在 manifest.json，游戏工具箱来源由用户逐个授权。
- 每次读取都要求在工具箱凭据窗口进行真实点击。
- 获取结果只返回工具箱表单，不自动保存、不检查登录态，也不执行签到。
- 扩展不记录、持久化或输出 Cookie、Token。
- 插件不可用时仍可在工具箱中手工粘贴 Cookie 或 Token。

## 测试

从仓库根目录运行 `pnpm run extension:test`。测试不访问真实站点，也不需要真实 Cookie 或 Token。
