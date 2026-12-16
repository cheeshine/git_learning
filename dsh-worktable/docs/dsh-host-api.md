# 宿主侧实测（DSH 0.2.0-rc.2）

> 实测来源：`~/.npm-global/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-*/lib/types/**/*.d.ts`，以及 `~/.dsh/profiles/web/` 的实际组成。版本一变就要重测。

## 1. 一个插件包的两半

```jsonc
{
  "main": "lib/index.js",            // ← 宿主半入口：跑在 dsh web 的 Node 进程里
  "exports": {
    ".":       "./lib/index.js",
    "./client": "./lib/client.js"    // ← 客户端半入口：跑在浏览器里
  },
  "dsh": {
    "client": { "platform": "web", "inject": [...] }   // 有这一行 = 声明了客户端半
  }
}
```

| | 宿主半 | 客户端半 |
|---|---|---|
| 跑在哪 | `dsh web` 的 **Node 进程** | 浏览器标签页 |
| 能做什么 | 挂 HTTP 路由、WebSocket、读写文件、spawn 进程、访问 `ctx.llm` 等 | 渲染 UI、`ctx.slots` 占座位、调前端服务 |
| 拿得到文件系统 | 拿得到 | 拿不到 |
| 改代码怎么生效 | 默认**重启 dsh web**；配 HMR 约 2 秒 | 浏览器**硬刷新** |

**两半跑在两个运行时里，不能互相直接调用**，只能通过 HTTP / WebSocket / Remote 通信。
本工作区的现成例子：`dsh-metrics-plus` 是**纯宿主半**（`"dsh": {}`，挂 `/api/metrics/*` 路由），UI 在另一个包 `dsh-usage-pill` 里 fetch 它。

## 2. `ctx.webServer` —— 在 DSH Web 上挂路由 ⭐

包：`@deepseek-ai/dsh-host-webserver`（**doc 明说：它不懂任何 harness 概念、它自己不服务文件**）。

```js
declare module '@deepseek-ai/cordis' {
  interface Context { webServer: WebServer }
}
```

```ts
register(route: { kind: 'exact'|'prefix'; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }): () => void
registerUpgrade(route: { path: string; handler: (req, res, socket: Duplex, head: Buffer) => void | Promise<void> }): () => void
registerFallback(handler): () => void      // 唯一的兜底座位
tapIndex(transform: (html: string) => string): () => void
get port(): number
get host(): '127.0.0.1' | '0.0.0.0'
```

- `path` 是**绝对路径、不带尾斜杠**；`exact` 逐字匹配，`prefix` 匹配 `p` 与 `p/<anything>`；**最长前缀胜出**（exact 未命中后查前缀表）。
- **handler 拥有完整响应生命周期**（可以保持连接不关，例如 SSE）。
- **重复的 `(kind, path)` 直接抛错** —— 所以 disposer 必须放进 `ctx.effect`，否则 HMR 重载时旧路由还在，立刻抛 duplicate。

```js
ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }), `my-plugin: ${path}`)
```

（本工作区 `dsh-metrics-plus/lib/index.js:58` 就是正确写法。）

- **`registerFallback` 已被 `dsh-web-app` 占着**（它挂 `frontend-static` 服务前端 dist）。第二个注册会抛错。所以插件只能用 exact / prefix。
- `tapIndex(transform)` 是往官方 index.html 里注入标记的逃生舱（纯 html→html 函数）。
- Config：`host`（只能是 `127.0.0.1` 或 `0.0.0.0`）、`port`、`compression`（`none`|`gzip`）、`compressionLevel`、`compressionThresholdBytes`。
- 事件 `webserver/index-inject(table)` —— 每次渲染 index 与 worker boot 时发出，监听者往里推自己的行。

### 访问控制（已实测，结论：必须自己把关）

**`webServer.register` 的路由完全不受保护** —— 既不走 trust fence，也不走 browser auth。实测：

| 请求 | 自家插件路由 | 官方 `/api` |
|---|---|---|
| 伪造 `Host: evil.example.com` | **200** | 403 |
| 无 cookie | **200** | 401 |

原因：fence 与鉴权**不在中间件里，而在 `/api` 那条前缀路由的 handler 内部**（`dsh-client-connection/lib/index.js` 里 `connection.admit(req)`：先 `isTrustedApiRequest` → 403，再 `browserAuth.isAuthenticated` → 401）。裸注册的 handler 绕过这一切。

**但可以复用，不必自带 token**：`HostConnectionService.admit(req)` 与 `requestRejection(req)` 是公开 API（`rpc-host.d.ts` 有声明）。在自己的 handler 里调 `ctx.get("connection").admit(req)`，拿到的就是与官方 `/api` **完全相同**的防护。实测复现：无 cookie → `rejection: 401`；伪造 Host → `rejection: 403`。

fence 规则（`isTrustedApiRequest`）：

- Host 必须是 loopback 或 `trustedHosts` 之一（绑 `0.0.0.0` 时自动并入本机所有非内部 IPv4 字面量，所以局域网 IP 天然可信）。
- `Sec-Fetch-Site: cross-site` → 直接拒。
- 带 `Origin` 时，其 host 必须等于 Host；**`Origin: null` 会抛错被 catch → 拒（403）**。

> **由此推翻一项待定设计：工作台页面必须是同源 iframe，不能用不透明源的 `sandbox`。**
> 实测：`Origin: null` + `cross-site` → 403；`Sec-Fetch-Site: cross-site` → 403；同源 `Origin` 或无 `Origin` → 通过 fence（落到 401，即只差 cookie）。`sandbox`（不带 `allow-same-origin`）会让页面变成不透明源，两种头都命中拒绝分支，等于**自断鉴权**。
>
> 代价要记账：同源 iframe 里项目页面的 JS 拿到**操作员权限**（可读父页面 DOM、可调 `/api` RPC）。这与「按钮执行脚本 = DSH 进程用户权限」是同一个信任层级，但触发方式从「点击」变成「打开页面」。想隔离就得走另一条路：不透明 `sandbox` + 客户端半申请一次性项目令牌（宿主半自校验 HMAC，绕开 fence），代价是自己实现令牌。

浏览器 cookie 形态（`dsh-client-connection` 的 `BrowserAuth`）：

- 名字 `dsh-auth-<base64url(sha256(authority))>`，**按 authority 绑定**（`127.0.0.1:3080` 与局域网 IP 各一份）。
- 属性 `Path=/; HttpOnly; SameSite=Strict`，**无 `Secure`**（HTTP 可用）。
  → `Path=/` 保证同源 iframe 的请求会带上；`SameSite=Strict` 同时替你挡了 CSRF。
- **只有 cookie 一条鉴权路径，没有 Authorization 头。**
- `authorizeIndex` 只在 `GET /` 且带启动 token 时签发 cookie（303 → `./`）。

当前 profile：`host: 0.0.0.0`，`trustedHosts`（填本机局域网 IP；运行时另外自动并入）。

### 事件流必须用 SSE，不能用 WebSocket

`registerUpgrade` 的匹配是 `upgrades.get(pathname)` —— **精确路径，没有前缀版本**。所以「一条路由服务所有项目」在升级路由上做不到；按项目注册升级路由 = 加项目就要改代码重启，直接违反架构决定。

→ 事件流走 **SSE**（`text/event-stream`），复用同一条 `/worktable` 前缀路由：

- 官方先例：`dsh-client-hmr` 的 `/plugins/events` 就是这么挂的（`kind: "exact"` + `text/event-stream`）。
- gzip 中间件**显式排除** `text/event-stream`（`dsh-host-webserver` 的 filter 里判 content-type）。
- SSE 只有服务端→客户端单向，正好够用（文件变更通知 + 任务输出）；客户端→服务端走普通 `fetch` POST。
- 实测：经前缀路由 SSE 连续心跳未中断，`openStreams` 稳定，心跳严格 2 秒一次（Node `requestTimeout` 默认 300 秒只约束「收完请求」，不影响已建立的响应流）。

```js
res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
res.write(': connected\n\n')          // 先发一行注释，让客户端立刻进入 open
res.on('close', () => streams.delete(res))   // 客户端断开必须清理，否则连接集只增不减
```

## 3. 资源协议 `dsh-resource://` —— 客户端白拿读文件

包：`@deepseek-ai/dsh-client-resources`（客户端侧）。

```ts
declare module '@deepseek-ai/cordis' { interface Context { resources: Resources } }

interface Resources {
  register<P extends ResourceProtocol>(provider: ResourceProvider<P>): () => void   // 每个协议只能一个 provider，重复抛错
  pin(address: string, signal: AbortSignal): void
  source(address: string): ObservableSnapshot<ResourceSnapshot<unknown>>
}
```

地址形态：`dsh-resource://<type>/…`，`type` 是协议名。官方 `file` 协议由 `dsh-api-workspace-files` 的客户端注册，两种地址：

```text
dsh-resource://file/session/<sessionId>/<workspace 相对或绝对路径>   ← 按该会话的根解析
dsh-resource://file/absolute/<绝对路径>                              ← 不带 session scope
```

**`useResource` 是全局标准 hook，每个 slot 组件都有**（`GlobalStandardProps`）：

```ts
useResource<P>(address: string): { status: 'none'|'loading'|'live'|'failed'; value: P | undefined; failure: RemoteFailure | undefined }
```

→ 显示图片、读文本**不需要宿主半、不需要注入服务**。`file` 协议还带失效流（文件被改写会自动刷新）。

## 4. `workspaceFiles` Remote —— 只读文件

包：`@deepseek-ai/dsh-api-workspace-files`。Wire 方法：

| 方法 | 路径词汇 |
|---|---|
| `read` / `readBytes` / `stat` / `changes` | **绝对路径**（消费者是资源系统） |
| `list` | **workspace 路径**（消费者是以 workspace 根为基的树） |

**没有 write / save / create —— 它是只读的。** 要写文件必须自己加宿主路由。

`read` 按行分页（`offset` / `limit`，上限 `maxLines`）；`readBytes` 按字节分窗（上限 `maxFileBytes` / `maxBytes`）——**大文件（比如视频）不要走这条路，会吃内存**。

## 5. 终端

| 服务 | 侧 | 形状 | 能用吗 |
|---|---|---|---|
| `ctx.terminals: TerminalSessionService` | 宿主 | `spawn(owner: Agent, request, signal)` / `startSend(owner, id, req)` / `read(owner, id, req)` / `registerBackend` | **每个方法都要 `owner: Agent`**，插件路由拿不到这个身份 |
| `ctx.terminalController: TerminalController` | 宿主 | `environment(agent,…)` / `shells(agent,…)` / `create(agent, req, signal)` / `follow(agent, id, attachmentId, signal)` / `write` / `resize` / `close` | 同上，`agent` 由 Gateway 提供 |
| `ctx.webTerminals: ClientTerminals` | 客户端 | `view(sessionId, key, contentId, terminalId?, shellPath?)` / `launchShells` / `close` / `retainTabs` / `recover` | 会话级终端服务，但是给**交互式终端视图**设计的，不是「跑一下拿输出」 |

→ 本工作台的「执行按钮」**直接 `node:child_process`**，注意 `shell: true` 做跨平台解析（Windows 下是 cmd/PowerShell，`.sh` 要显式调解释器）。
脚本权限 = DSH 进程的用户权限，**独立于 Agent 权限**（和官方终端窗同一句话）。

## 6. HMR —— 宿主半代码热重载

包：`@deepseek-ai/dsh-hmr`。**`dsh-base/cordis.patch.yml` 里的实际配置**：

```yaml
    # Profile configuration reloads by default; module roots are opt-in.
    - id: hmr
      name: '@deepseek-ai/dsh-hmr'
      disabled: !!js "!ctx.get('profileContext')"
      config:
        root: []
```

→ 在 web profile（有 `profileContext`）里 HMR **开着，但模块监听是空集**。**默认只热重载 profile 配置；改宿主半代码要重启 `dsh web`。**

监听的是哪些文件（`dsh-hmr` 里对 `profile` 的实际接线）：

| 文件 | 改它触发 |
|---|---|
| profile 的 `cordis.patch.yml`（`profile.patchPath`） | 重新 `reconcileProfilePatches`，**增删插件行热生效** |
| `$DSH_HOME/cordis.patch.yml`（home 层） | 同上 |
| profile 的 `package.json`（`dsh.profile.bundles`） | 同上 |

**已实测：改 patch 文件即可热挂载/热卸载插件，不用重启。**

| 动作 | 结果 |
|---|---|
| 从 patch 删掉插件行 | 路由约 9 秒内变 404（热卸载） |
| 再加回来 | 约 11 秒内恢复 200（热挂载） |

→ 开发期挂/拆插件、以及**开宿主半 HMR（给 `hmr` 加 `config.root`）**都不必重启 `dsh web`，延迟只有 chokidar 的约 2 秒写入稳定窗口 + 100ms debounce。**加插件要重启**这条老印象是错的。

**挂载失败是静默的** —— 这是最容易误判「改了没生效」的坑。`reconcileProfilePatches` 失败时只在日志里 warn，然后**保留正在跑的旧树**（源码注释：`a hot-reload of a live app must never take the process down`）。所以「热挂载新插件」看起来没反应，多半是**插件自己加载时就抛了**（比如裸导入解析不到），而不是热重载没工作。排查顺序：先看 `dsh web` 的日志，别急着怀疑机制。

> profile `package.json` 里那个 `"patchReload": "live"` **在本机装的 DSH 里查不到任何实现**（全量 grep 无命中），不要依赖它。真正干活的是 `dsh-hmr` 的 `watchConfig` + `reconcileProfilePatches`。

**重启前可离线校验**，别拿崩掉的 `dsh web` 试错：

```bash
dsh --profile web --dump-config        # 组合整棵树后退出；exit 0 = patch 合法、insert 被识别
```

```yaml
- id: hmr
  config:
    root: ["/绝对/路径/到/插件源码"]     # 必须指向源码真实路径，不能是 profile 里的软链
```

配置项：`base`（默认 Context 的 base URL）、`root`（包默认 `["."]`，组合里被设成 `[]`）、`ignored`（默认 `["**/node_modules", "**/.*", "cache", "data"]`）、`debounce`（默认 100ms）。精确配置监听默认 `awaitWriteFinish: true`（chokidar 2 秒写入稳定窗口）——**所以不是「立刻」，是编辑停下后约 2 秒**。注意 `watchConfig` 会**丢掉 `ignored`**，所以配置文件的监听不受那条 ignore 规则影响。

> **patch 是整行替换 config，不合并**（`dsh-base` 头部注释明写），改动时要把想保留的字段一起写全。

## 7. 两条时间线（设计准则的来源）

| 改什么 | 生效方式 |
|---|---|
| 项目里的文件（页面、脚本、数据） | **即时**，下次请求就是新的 |
| 工作台能力 API **读的文件** | **即时** |
| 工作台**新增/修改一条路由**（宿主半代码） | 配了 HMR → 约 2 秒；没配 → **重启 dsh web** |
| 工作台客户端半 | 浏览器硬刷新 |

→ **路由要少而稳，内容要多而活。**

## 8. 容易踩的坑

- **软链插件不能裸导入 DSH 自己的包**（最危险的一条）。插件经 `~/.dsh/profiles/web/node_modules/<name>` 软链挂载后，Node 按 **realpath** 解析模块，裸导入要从插件的真实位置往上找，而工作区里只有 `/home/<user>/workspace/node_modules/@deepseek-ai/dsh-tools`。实测以下**全部 UNRESOLVABLE**：`@deepseek-ai/schemastery`、`send`、`serve-static`、`range-parser`、`mime-types`。
  - 危害不止插件自己坏：解析失败会让整个 profile 的**热重载/启动失败**（重启时直接起不来，热重载时静默保留旧树）。
  - 两条出路：① **零依赖** —— 只用 `node:*` 内置模块和相对导入（本工作区 `dsh-metrics-plus` 就是这么做的，推荐）；② 往 `/home/<user>/workspace/node_modules/@deepseek-ai/` 补软链（`dsh-session-rename` 用 `dsh-tools` 就是这么解决的）。
- **HTTP Range 要自己实现，且别指望 `send`**。`registerFallback` 被 `dsh-web-app` 占着（插件只能用 exact / prefix），而 profile 里的 `send` / `range-parser` 因上一条**导入不进来**。→ 用 `node:fs` 手写约 40 行（解析 `Range`、回 `206` + `Content-Range`、声明 `Accept-Ranges: bytes`），顺便保持零依赖。视频拖进度条就靠它。
- **`register` 的 disposer 必须进 `ctx.effect`**，否则重载时旧路由还在，立刻抛 duplicate。
- **构建必须在包目录内执行**，在仓库根构建会把产物写错位置，宿主仍加载旧 bundle。
- **响应头要 `Cache-Control: no-store`**，否则浏览器会拿旧文件，「改了看不见」。
