# 架构与实现（可复刻指南）

> **本文的目的**：另一个 agent 不读本仓库源码、不翻其他文档，凭本文就能实现同款「项目工作台」。
> 因此平台 API 签名、协议格式、踩过的坑全部收进来了；**决策理由**见 [design.md](design.md)，实测取证过程见 [dsh-host-api.md](dsh-host-api.md) / [dsh-client-api.md](dsh-client-api.md)。
> 平台事实实测于 DSH 0.2.0-rc.2，版本变了要重测。

## 1. 要实现什么

在 DSH Web 的右列给每个项目一个常驻页面：**显示什么、怎么显示由项目目录里的数据定义，工作台只提供入口和承载**。

```text
~/workspace/<项目>/.worktable/
├── worktable.json     导航 + 接口声明（纯数据）
├── index.html         起始页
└── pages/*.html       各页面，普通 HTML/JS，想怎么写怎么写
```

四条核心不变式（实现全程不要破）：

1. **一条路由**：DSH 路由表只注册 `/worktable` 一次前缀，永不改。加项目/加接口/改脚本都不重启。
2. **接口是数据不是路由**：命令串与文件路径只从 `worktable.json` 读，客户端只给接口名。
3. **任务归宿主管**：进程与输出缓冲在宿主半内存里，页面刷新/切走不丢；每次执行都是新进程，无缓存。
4. **页面 = 可信**：同源 iframe（被官方鉴权逼的），项目页面持有操作员权限，信任单位是项目目录。

功能清单：项目列表（pin 置顶）· 页签导航（清单驱动）· 静态托管 · command/file 两种接口 · 任务模型（状态/输出/停止）· agent 两个工具（open 推指令 / state 拉状态）· 页面→会话求助（postMessage 桥）· 按会话定向的 SSE 指令流。

## 2. 平台前置知识（DSH 插件 API 实测速查）

### 2.1 插件包形态

一个插件包两半，跑在两个运行时里，**不能互相直接调用**（只能 HTTP/SSE 通信）：

```jsonc
// package.json
{
  "type": "module",
  "main": "lib/index.js",           // 宿主半：dsh web 的 Node 进程
  "exports": { ".", "./index.js", "./client": "./lib/client.js" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [                    // 客户端半要用的服务包（硬刷新即生效）
        "@deepseek-ai/dsh-api-remotes",
        "@deepseek-ai/dsh-api-session-controller",   // sessions 服务（页面发消息用）
        "@deepseek-ai/dsh-client-ui-sidebar-right",  // 右栏 tab 座位
        "@deepseek-ai/dsh-client-ui-slots"
      ]
    },
    "compatibility": { "dsh": "0.2.0-rc.2", "node": ">=22.13.0", "profiles": ["web"] }
  }
}
```

```yaml
# cordis.patch.yml —— 向插件表 insert，别的一行不写
- insert:
    - id: worktable
      name: dsh-worktable
```

挂载：profile 的 `package.json` 里 `dsh.profile.bundles` 以 `link:` 指向插件目录。**挂/拆插件不用重启**（改 patch 文件被 `dsh-hmr` 热应用，约 10 秒）；**改宿主半源码**要重载插件（插件页把 bundle 开关一次，或给 profile 的 hmr `config.root` 加插件真实路径）；**改客户端半**浏览器硬刷新即生效。

改完先离线校验再验证：`dsh --profile web --dump-config`（exit 0 = patch 合法）。**热挂载失败是静默的**（只 warn、保留旧树），「没反应」先看 `dsh web` 日志。

### 2.2 宿主半关键 API

```js
import { spawn } from 'node:child_process';          // 只准用 node:* 内置模块！
```

- **零依赖是硬约束**：插件经软链挂载后 Node 按 **realpath** 解析，裸导入 `@deepseek-ai/*`、`send` 之类全部解析失败，**整个 profile 起不来/热重载静默保留旧树**。只用 `node:*` + 相对导入。

```ts
// ctx.webServer（包 @deepseek-ai/dsh-host-webserver）
register(route: { kind: 'exact'|'prefix'; path: string; handler(req: IncomingMessage, res: ServerResponse) }): () => void
registerUpgrade({ path, handler }): () => void   // 只有精确路径，没有 prefix 版
// path 是绝对路径不带尾斜杠；prefix 匹配 p 与 p/<anything>，最长前缀胜出；
// 重复 (kind,path) 直接抛错 → disposer 必须进 ctx.effect(() => () => dispose(), 'name')
```

- **路由不受任何官方保护**（实测伪造 Host → 200、无 cookie → 200）。每个请求第一件事：

```js
const connection = ctx.get('connection');
if (connection !== undefined) {
  const admission = connection.admit(req);
  if (admission.rejection !== undefined) {   // 401 或 403
    res.writeHead(admission.rejection); res.end('unauthorized|forbidden'); return;
  }
}
```

- **事件流用 SSE 不用 WebSocket**（升级路由无前缀版，按项目注册 = 加项目要重启）。SSE 模板：

```js
res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
res.write(': connected\n\n');                       // 先发注释让客户端立刻 open
res.write(`data: ${JSON.stringify(payload)}\n\n`);
const beat = setInterval(() => { try { res.write(': ping\n\n') } catch {} }, 25000);
beat.unref?.();                                     // 心跳别阻止进程退出
res.on('close', () => { clearInterval(beat); /* 从连接表删掉 */ });
```

- 响应头一律 `Cache-Control: no-store`（否则浏览器拿旧文件，「改了看不见」）。HTTP Range 要手写（`send` 导不进来）：解析 `bytes=a-b`、回 206 + `Content-Range`、声明 `Accept-Ranges: bytes`（视频拖进度条靠它）。
- 工具注册手写定义、不 import `defineTool`（零依赖）：

```js
ctx.inject(['tools'], (toolCtx) => {
  const dispose = toolCtx.tools.register({
    name, description,
    parameters: { type: 'object', properties: {…}, required: […] },   // JSON Schema
    output: { schema: {}, render(_args, value) { return [{ type: 'text', text }] } },
    async execute(args, exec) { … }   // exec.agent.id 就是发起会话的 SessionId
  });
  toolCtx.effect(() => () => dispose(), 'name: tool');   // 不回收会撞重复注册
});
```

### 2.3 客户端半关键 API

产物是单文件 bundle，手写（不建构建）：

```js
window.__ModuleLoader__.load({
  id: 'dsh-worktable',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;            // 不能写 JSX！
    // 基座白名单只 8 个模块可 require：react, react/jsx-runtime, react-dom, react-dom/client,
    // @deepseek-ai/cordis, dsh-client-store, dsh-client-ui-slots, dsh-client-ui-primitives, dsh-client-ui-dockkit
    // 其余官方服务走 ctx 注入（package.json 的 dsh.client.inject），不是 import
    const inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];   // 注入的是服务名
    function apply(ctx) { … }
    exports.apply = apply; exports.inject = inject;
    return module.exports;
  }
});
```

右栏 tab 三件套（照抄官方 `dsh-client-ui-sidebar-files`）：

```js
// ① 类型
ctx.effect(() => ctx.sidebarRightTabs.register({
  id: 'dsh-worktable',          // 实现身份，正文 key 用它
  kind: 'worktable',            // 判别符，openTab 用
  title: () => '工作台',
  keepMounted: true,            // 切走会话正文不卸载（iframe 后台活着）；不设则切回即整页重载
  guide: [{ id, order, title: () => '…', description: () => '…' }],   // 进右栏 + 菜单
}), 'id: tab type')

// ② 正文（同 id 作 key）
ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () =>
  ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-worktable' }, WorktableBody)
), 'id: tab body')
```

客户端服务（`ctx.get(name)`，**在 apply(ctx) 里捕获**，模块作用域没有 ctx）：

| 服务 | 用法 | 说明 |
|---|---|---|
| `uiSession` | `uiSession.current.getSnapshot().key` | 前台会话 id |
| `sessions` | `sessions.binding(id).session.prompt([{type:'text',text}], 'queue')` | **以用户身份往会话排一条消息**（官方聊天框同一条路）。签名是**位置参数** `prompt(content, mode, signal, requestId)`，content 是块数组。binding 拿不到就 `retainAgentScope(id)` 借一份、用完 `release()` |
| `sessions` | `sessions.list.getSnapshot()` | `{ ids, byId, phase }`，`phase==='ready'` 才算读完；有 `subscribe(fn)` |
| `workspaces` | `workspaces.list.getSnapshot().archivedSessionIds` | 归档会话集合 |
| `sidebarRight` | `sidebarRight.openTab('worktable')` | 把右列切到工作台（布局是浏览器 localStorage 状态，宿主半无法代开） |

> **坑**：服务名是 `sessions`，没有 `sessionController`（照宿主半想出来的名字，客户端探测全是 undefined）。

**样式坑**：DSH 深色只挂在 `body[data-ds-dark-theme]`，从没写进 DOM 的 `color-scheme`。原生控件（`<select>` 弹层、滚动条）和 iframe 内页面的 `prefers-color-scheme` 会跟随操作系统/UA 浅色 → 浅底浅字看不清。修法：给控件用 CSS 写 `color-scheme: light` + `body[data-ds-dark-theme] … { color-scheme: dark }`（注入 `<style>`，别内联）；`<iframe>` 元素上也要声明 `color-scheme`，它才会传给被嵌文档。

## 3. 数据模型（规范）

### 3.1 worktable.json

```jsonc
{
  "title": "项目名",              // 选择器标签/卡片标题；缺省回落目录名
  "description": "一句话介绍",     // 卡片上最多两行
  "pin": true,                   // 置顶（宿主半排序：pin 先，再按目录名）
  "pages": [                     // 页签；不声明 = 单页 index.html，不画页签
    { "id": "home", "title": "总览", "entry": "index.html" }   // entry 缺失/重复 id 的项跳过
  ],
  "endpoints": {
    "run":   { "kind": "command", "cmd": "./scripts/run.sh", "label": "跑一次" },
    "stats": { "kind": "command", "cmd": "python scripts/stats.py", "singleton": true, "wait": false },
    "draft": { "kind": "file", "path": ".worktable/var/draft.txt", "maxBytes": 262144 }
  }
}
```

command 字段：`cmd` 必选（shell 串）；`cwd` 相对项目目录、规范化后不许越出（默认项目根）；`singleton` 默认 true（同接口在跑回 409）；`wait` 默认 false（true = 宿主等 ≤20s 直接回输出）。
file 字段：`path` 必选，相对项目目录、不许越出；`maxBytes` 默认 256KiB；GET 读 / POST 整体覆盖写（父目录自动建）。

**边界**：kind 集合是插件固定的，endpoint 实例是项目数据（任意多）——别长成低代码平台。`events`/`api`/`tasks` 是项目级保留段名。

### 3.2 任务模型（宿主半内存）

| 字段 | 说明 |
|---|---|
| `id` | `${Date.now().toString(36)}-${seq}` |
| `project` / `endpoint` / `cmd` / `cwd` | 来源与实际执行 |
| `status` | `running` / `exited`(0) / `failed`(≠0) / `killed` |
| `output` / `truncated` | 环形缓冲 64KiB，超了丢最旧置 truncated |
| `startedAt` / `endedAt` / `exitCode` / `signal` | 终态记录 |

语义：每项目留 20 个任务（从最旧已结束淘汰，running 不淘汰）；`spawn(cmd, {shell:true, detached:true})` 自成进程组；kill = 进程组 SIGTERM → 1.5s 后 SIGKILL；插件卸载 kill 所有 running。

### 3.3 HTTP API（全部先过 admit）

```text
GET  /worktable                        → { mount, root, projects: [{name,title,description,pin,pages}] }
GET  /worktable/events?session=&project=   → SSE 挂载级（见 3.4）
GET  /worktable/<项目>/<文件...>        → 静态托管 <项目>/.worktable/ 下的文件（Range/HEAD；目录补 index.html）
GET  /worktable/<项目>/events          → SSE 项目级（变更/任务输出，M3）
GET  /worktable/<项目>/api             → { endpoints: [{name,kind,label}] }（不含命令串）
POST /worktable/<项目>/api/<名字>       → command: 202 {task} / wait 型 200 {task,output} / 409 已在跑
GET|POST /worktable/<项目>/api/<名字>   → file: GET 读（404 不存在/413 超限/400 目录）；POST 写（body 即内容）
GET  /worktable/<项目>/tasks           → { tasks: [摘要] }
GET  /worktable/<项目>/tasks/<id>      → { task: 摘要+output }
POST /worktable/<项目>/tasks/<id>/kill → { ok, killed, task }
```

错误一律 JSON `{ ok:false, error, message }`；路径解析用 `resolve(base,...segments)` 后验证仍在项目目录内（防 `..`/绝对路径/符号链接穿越，越界 403）。

### 3.4 SSE 协议

**挂载级 `/worktable/events?session=&project=`**（每个打开的页面一条连接；`?session=` 报「我在看哪个会话」= 定向用，`?project=` = 状态工具用；会话或项目一变**客户端重建连接**，EventSource 改不了 URL）：

```text
server → { type:'hello', session, project }          连上先发
server → { type:'open', project, title, session, at } agent 的打开指令
server → ': ping'                                    25s 心跳
```

**定向四规则**（deliver(command, session)，返回 `{delivered, mode, connected}`）：

| 情况 | 行为 | mode |
|---|---|---|
| 知道会话，有页面匹配 | 只推给匹配页 | `session` |
| 知道会话、无匹配、只有一页连着 | 推给它（覆盖刚加载没报会话的窗口） | `sole-page` |
| 知道会话、多页都不匹配 | 不推 | `miss` |
| 不知道会话（exec 无 agent） | 广播全部 | `broadcast` |

客户端再核一次会话（双保险）。返回值的 message 按 mode 措辞，让 agent 说的话跟实际一致。**硬前提**：页面必须连着 SSE，否则 `delivered:0`。

**项目级 `/<项目>/events`**（M3）：`{ changes: ["index.html", ...] }` —— 推路径不推重载，页面自己决定怎么刷新。

### 3.5 页面 ↔ 客户端半 postMessage 协议

页面在 iframe 里 `parent.postMessage(...)`；客户端半只认 `event.source === frameRef.current.contentWindow`。**所有回执带 `build` 版本戳**（客户端半改代码就升，页面靠它认「嵌的是不是旧版」）：

| 页面发 | 客户端半做 | 回执 type 与负载 |
|---|---|---|
| `{type:'worktable:ping'}` | 报状态 | `worktable:pong` `{ok, session, service, controller, build}` |
| `{type:'worktable:ask', text}` | `sessions.binding(sid).session.prompt([{type:'text',text}], 'queue')` | `worktable:ask-result` `{ok, error?, session, build}` |
| `{type:'worktable:navigate', path, query}` | 按 pages 找 entry → 写挂载表 + 切页签（**页面不许自己 location.href**，否则工具条高亮错位） | `worktable:navigate-result` `{ok, page}` |
| `{type:'worktable:open-project', project}` | 校验项目存在 → 换项目 | `worktable:open-project-result` `{ok, project}` |

ask 的三条硬保证：`.catch` 不省、8s 超时也 settle、收尾只发生一次——**绝不静默失败**。页面发按钮前先 ping 自检。

## 4. 实现步骤（每步可验证）

| 步 | 做什么 | 验证什么 |
|---|---|---|
| **0. 骨架** | package.json + cordis.patch.yml + 宿主半挂一条 prefix 路由回静态文件 + 客户端半右栏 tab + iframe | `dsh --profile web --dump-config` exit 0；GUI 右列出 tab、iframe 能加载页面；改项目文件即时可见（no-store） |
| **1. 清单与导航** | 宿主半 `readManifest`/`listProjects`；客户端半 `fetchPages` 画页签、fetchProjects 画选择器 | 多页项目出页签；坏清单退回单页不崩 |
| **2. 鉴权** | 每个请求过 `connection.admit(req)` | 无 cookie → 401、伪造 Host → 403 |
| **3. 任务模型** | endpoints + command kind + tasks 路由 + kill | spawn/kill/截断/409 单测（test/host.mjs 模式）；页面轮询看到输出 |
| **4. file kind** | GET/POST 声明文件 | 越界 400、超限 413、写入逐字节验证 |
| **5. agent 工具** | worktable_open（deliver 四规则）+ worktable_state | 单测四规则；真实调用一次（delivered/mode 如实） |
| **6. 页面→会话** | postMessage 桥 + ping 自检 + dsh.client.inject 加 session-controller | 真 GUI 端到端：ping 回版本戳，真发一条排进会话 |
| **7. 按会话定向** | 连接带 `?session=`，会话变更重连 | 多页面只切该切的那个（未验过的边界如实标注） |

## 5. 参考实现要点（本仓库现状）

- **宿主半** `lib/index.js`（~1000 行）：`apply(ctx, config)` 里 `root = resolve(config?.root ?? process.cwd())`；handler 五步分发（admit → 挂载级保留段 → 项目列表 → 项目级保留段 → 静态托管）；`matchProject` 三级放宽匹配（原名→归一化→子串，命中多个报歧义不猜）。
- **客户端半** `lib/client.js`（~900 行）：`WorktableBody` 状态机 —— `mounted` 页签保活表（访问过的页各挂一个 iframe，非当前页 `display:none`，切页签不重建）；`pageQuery`（navigate 设的查询串单独存，防被重算 effect 覆盖；手点页签清空）；项目选择按会话存 `localStorage["dsh-worktable.project:<sessionId>"]` + 全局兜底一份，会话归档/消失由 `pruneStoredProjects()` 清理（读不到状态不删）。
- **打开指令链**：agent 调工具 → `exec.agent.id` 取发起会话 → deliver 推 `{type:'open'}` → 页面 `handleOpenCommand`（记项目 → `openTab` → 通知该会话正文换项目）。
- **本项目自己的页面 = 项目卡片墙**：`GET /worktable` 拿列表，点卡片 `postMessage open-project`；页面单独打开（无父窗口）退化成直接跳 `/worktable/<项目>/`。
- 测试：`test/host.mjs`（task/kill/截断/409/定向）、`test/match.mjs`（项目解析）。

## 6. 陷阱清单（动手前过一遍）

- [ ] 裸导入第三方包 → **整个 profile 加载失败**。只用 `node:*`。
- [ ] 漏 `connection.admit(req)` → 项目接口暴露给局域网。
- [ ] register disposer 不进 `ctx.effect` → 热重载撞 duplicate 抛错。
- [ ] 用 WebSocket → 改不动（升级路由无前缀版）。用 SSE。
- [ ] 响应头缺 `Cache-Control: no-store` → 「改了看不见」。
- [ ] 服务名写 `sessionController` → 客户端探不到。是 `sessions`；`prompt` 是位置参数。
- [ ] 页面自己 `location.href` 切页 → 工具条高亮错位。走 `worktable:navigate`。
- [ ] 项目选择用单个全局 localStorage key → 多会话串台。按会话存。
- [ ] iframe 不声明 `color-scheme` / 原生控件不声明 → 深色主题下浅底浅字。
- [ ] 热挂载失败是静默的 → 「没反应」先看 `dsh web` 日志，别怀疑机制。
- [ ] 工具注册/路由注册不回收 → 热重载撞重复注册。
- [ ] 测试桩里 `req.body` 直接给字符串/Buffer（真 IncomingMessage 走流）——读 body 两条路都要支持。

## 7. 安全边界

1. 每个请求先过 admit（见 2.2）。
2. 命令/路径只从清单读：客户端给不了任意命令、写不到声明外的文件；cwd/path 规范化后必须落在项目内。
3. **同源 iframe = 项目页面持有操作员权限**（显式契约）：同源是被官方鉴权逼的（不透明 sandbox → `Origin: null` → 围栏 403）。**打开来历不明项目的工作台 = 让对方以你的身份运行。** 要隔离改「不透明 sandbox + 一次性项目令牌（宿主自校验 HMAC）」，是独立升级项。
4. SSE 与指令同过 admit；指令负载只含项目名不含数据。
