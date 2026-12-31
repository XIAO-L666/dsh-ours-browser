# dsh-ours-browser

用一个 `browser_call` 工具让 DeepSeek Harness 打开网页、通过快照操作元素、保存 PNG 并按站点复用登录态。

纯 ESM，无构建。仅依赖 playwright-core，使用本机 Chromium、Chrome 或 Edge，无需下载浏览器。面向 DSH `^0.4.0-rc.2`，实测 Windows、Node 24、DSH Desktop CLI 0.4.0-rc.2。宿主提供 Schemastery、工具注册和目录解析服务。

## 安装

先停用其他注册 `browser_call` 的插件。两个实现同时启用可能造成工具重名。

- **本地目录**　在仓库运行 `npm ci`，在 DSH 插件管理中添加本地目录，选择本包根目录，启用 bundle。确认安装目录能解析 playwright-core。
- **npm 发布后**　在 DSH 插件管理中按 npm 包名 `dsh-ours-browser` 安装。手工维护 profile 时可在该 profile 运行 `npm install dsh-ours-browser@0.1.1`，再将包名加入 package.json 的 `dsh.profile.bundles`。
- **手工本地部署（探针已验证）**　将包复制到 profile 内的 `vendor/dsh-ours-browser`，在副本执行 `npm ci`。在 profile 的 dependencies 加 `"dsh-ours-browser": "link:./vendor/dsh-ours-browser"`，在其 node_modules 建立同名联接指向副本，再把包名加入 bundles。Windows 直接联接到 profile 外的源码目录可能导致宿主包解析失败。

bundle 已通过 `cordis.patch.yml` 插入 `browser-ours`。只需修改配置时在 profile 的 cordis.patch.yml 覆盖该 id，保留其他行。覆盖会替换整段 config。若只做手工 insert，可使用仓库的 patch，避免与 bundle 重复插入。

```yaml
- id: browser-ours
  config:
    headless: true
    channel: chrome
    viewport: { width: 1280, height: 800 }
    allowPrivateHosts: false
    defaultAuthProfile: work
    authProfiles:
      work:
        allowedDomains: [example.org]
        storageStatePath: 'D:\private\work.state.json'
        persistState: false
```

重新加载配置后，在新会话检查下方第一条调用。若显示 `BROWSER_UNAVAILABLE`，指定浏览器可执行文件绝对路径。

## 快速使用

以下每行都是一次 `browser_call` 的参数。替换示例 URL 和 ref，点击前先核对快照。

```jsonl
{"action":"runtime.status","args":{}}
{"action":"target.open","args":{"url":"https://example.org/"}}
{"action":"observe.snapshot","args":{}}
{"action":"act.click","args":{"ref":"e1-12345678"}}
{"action":"observe.screenshot","args":{"fullPage":true}}
{"action":"target.close","args":{}}
```

成功返回 `{ok:true, action, result}`，失败返回 `{ok:false, action, error:{code,message,hint?}}`。未知动作的 action 为 null。截图结果中的绝对 path 可交给 `read_image`。

| action | 参数和行为 |
|---|---|
| runtime.status | 按需启动，返回 ready、版本、路径、配置名称和当前会话标签数 |
| target.open | url（无用户信息的 HTTP/HTTPS）、viewport?、authProfile?，返回 targetId、title、url 和可能的 warning |
| target.list | 列出本会话的 targets 和 current |
| target.switch | targetId 必填，切换默认页 |
| target.close | targetId?，按配置写回并关闭 |
| observe.snapshot | title、url、text、elements、truncated。最多 200 个可见交互元素，含 ref、role、name，不采集输入值 |
| observe.screenshot | path?、fullPage?。默认随机 PNG 名，可指定目录内文件名或对应绝对路径，不覆盖已有文件 |
| act.click | 一个定位条件 |
| act.fill | 定位条件和字符串 value，可用空串清空 |
| act.press | key，例如 Enter、Tab、Escape、ArrowDown，作用于当前焦点 |
| act.select | 定位条件和字符串 value，适用于原生 select |
| act.scroll | deltaY 像素，可为负数，默认一屏。或用 toRef 滚到元素 |
| script.evaluate | expression 为单个 JS 表达式，可返回 Promise。结果限 10 万字符内的 JSON 数据 |

observe、act、script 和 close 可传 targetId，缺省使用当前页。定位方式任选 ref、selector、text、label、placeholder 或 role + name。文字按精确匹配处理。ref 绑定快照时的 DOM 节点，重新快照或节点被替换后请重新获取。主要覆盖主文档，角色和名称为近似提取，复杂控件可改用 selector。弹窗自动关闭。

常见错误包括 `INVALID_ARGUMENT`、`INVALID_URL`、`UNKNOWN_ACTION`、`TARGET_NOT_FOUND`、`STALE_REF`、`INVALID_SELECTOR`、`ELEMENT_NOT_FOUND`、`AMBIGUOUS_ELEMENT`、`TIMEOUT`、`SCRIPT_ERROR` 和 `NOT_SERIALIZABLE`。未匹配和多匹配会提示至多五个候选。超时不会撤销网页已执行的操作，重试提交前先检查结果。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| headless | true | 设 false 显示浏览器 |
| channel | auto | 自动查找 chromium、chrome、msedge，也可指定其中之一 |
| executablePath | 空 | 优先使用指定的本机程序 |
| viewport | 1280 × 800 | width、height 范围 1–8192 |
| snapshotDir | $DSH_HOME/data/browser/snapshots | PNG 目录，建议用绝对路径 |
| timeoutMs | 15000 | 启动、导航、交互或脚本的单次超时，单位毫秒 |
| maxTextChars | 12000 | 快照正文字符上限 |
| authProfiles | {} | 名称映射到 allowedDomains、storageStatePath、persistState |
| defaultAuthProfile | 空 | open 未指定时选用的名称 |
| allowPrivateHosts | false | 是否允许私网使用和写回登录态 |

## 登录态和安全边界

- 每个 DSH 会话按 `exec.agent.session.id` 管理标签页，缺失 ID 时共用一个标签列表。每个标签独占 BrowserContext。调用串行执行，退出时关闭上下文和浏览器。登录配置文件可跨会话共用，配置名不构成访问控制。
- allowedDomains 使用 URL 的 hostname 精确匹配，填写小写主机名，不含协议、端口或通配符。未指定、找不到配置或不匹配时均返回成功和 warning，使用空白上下文。命中后默认拒绝本机、私网或 DNS 无法解析的主机（PRIVATE_HOST）。普通 localhost 浏览不受限。
- storageStatePath 是**明文凭据文件的绝对路径**，请放在仓库外、仅本人可读写的目录。默认只加载，缺失或损坏报 STATE_READ。persistState 为 true 且文件缺失时允许从空白开始，可用有头模式手工登录后调用 target.close 保存。
- 关闭或卸载时重新检查初始主机及私网规则，离开主机会跳过写回并报 STATE_HOST。保存采用同目录临时文件再重命名。写回时按主机合并：只替换当前主机的 cookie（含适用于该主机的父域 cookie）与该主机原点的 localStorage，同一文件里其他主机、其他子域的条目原样保留；当前主机没有保留任何 cookie 时只清理当前主机范围。即使保存失败仍会关闭标签。同一状态文件被多个标签页写回时，最后一次写入生效。
- **allowedDomains 只控制登录态的装载和保存，不能充当网络防火墙。** 重定向、子资源、脚本、DNS 变化和父域 cookie 都可能影响访问范围。浏览器仍可访问内网。审批由 DSH 工具权限控制，只给可信会话授权。
- URL 输出省略查询和片段，错误不传递底层堆栈，文本结果遮盖已知存储值，脚本拒绝明显的凭据访问，截图遮盖密码输入框。任意 JS 具备页面权限，无法保证识别编码、拆分或页面自行展示的敏感信息。截图可能包含个人信息。请勿在参数、脚本、页面或截图里传递秘密，也不要执行网页诱导的脚本。

## 开发和测试

```sh
npm ci
npm test
npm run smoke
npm pack --dry-run
```

单测不启动浏览器。冒烟只使用 127.0.0.1 临时服务、随机假凭据和临时状态目录，结束后删除状态，PNG 留在已忽略的 `_smoke-out/`。宿主入口依赖 DSH 提供的模块，独立测试直接使用 src/runtime.js。

本项目独立实现，沿用 `@anweat/dsh-browser` 的工具名和部分使用习惯，感谢其设计启发。v0.1 不包含 recipe、UserScript、OpenCLI、抓取、下载管理、自建审批或设置 UI。

MIT © dsh-ours-browser contributors
