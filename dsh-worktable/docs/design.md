# 设计

## 需求

项目里常有这些东西：一堆文本文档（读起来不美观）、一个写完但非程序员不会用的脚本、生成的视频/图片。用户希望每个项目有一个**页面**能承载这些内容的展示。

但**页面显示什么、怎么显示，由项目自己定义**。工作台只提供入口和承载。

## 形态

一个 DSH 插件，两半：

- **宿主半**：在 DSH Web 上挂一条前缀路由 `/worktable`，内部按路径分发；负责静态托管、跑命令、文件读写、变更推送、列项目。
- **客户端半**：右列一个面板，里面是 iframe + 导航（读清单驱动）。

项目侧只有数据：

```text
~/workspace/<项目>/.worktable/
├── worktable.json     导航 + 接口声明
├── index.html         起始页
├── pages/*.html
└── scripts/*.sh
```

## 路由与分发

**只有一条注册**（`ctx.webServer.register({kind:'prefix', path:'/worktable', handler})`），注册后永不改动。handler 内部：

```text
GET /worktable/<项目>/<文件...>     → 读 <项目>/.worktable/<文件>，静态返回
GET /worktable/<项目>/api/<名字>    → 读 <项目>/.worktable/worktable.json（每次请求现读）
                                     → 查 endpoints[名字] → 按 kind 执行
GET /worktable/<项目>/events        → SSE（text/event-stream），推该项目的文件变更 / 任务输出
GET /worktable/events               → SSE，挂载级：把 agent 的指令广播给所有打开的页面
```

**每个请求第一件事：调 `ctx.get("connection").admit(req)`，没通过就按返回码（403 / 401）结束。** 裸注册的路由不受任何官方保护（实测：伪造 `Host` 打自家路由 200，打官方 `/api` 403），不调这一行就等于把项目接口暴露给局域网。详见 `dsh-host-api.md` 第 2 节。

**事件流是 SSE 不是 WebSocket**：`registerUpgrade` 只支持精确路径、没有前缀版，按项目注册升级路由会让「加项目」变成「改代码+重启」，违反本设计的核心不变式。SSE 走同一条前缀路由，刚好够用（变更通知本来就只有服务端→客户端单向）。

**handler 里没有项目名、没有接口名的硬编码。** 所以：

| 项目里的操作 | DSH 路由表 | 要重启 DSH Web？ |
|---|---|---|
| 新增 / 删除项目 | 不变 | 否 |
| 项目加 / 删 / 改接口 | 不变 | 否 |
| 项目改接口实现（改脚本） | 不变 | 否 |
| 项目页面崩溃 | 不变 | 否（自己那个 iframe） |
| 项目脚本死循环 | 不变 | 否（子进程，可 kill） |
| **工作台新增一种接口 kind** | 变 | 是（插件升级，低频） |

## 接口的数据模型

**接口 = 数据，不是路由。** 一套固定的 kind，无限的项目实例。

```jsonc
{
  "title": "项目名",
  "pages": [
    { "id": "home", "title": "总览", "entry": "index.html" }
  ],
  "endpoints": {
    "run":   { "kind": "command", "cmd": "./scripts/run.sh" },
    "stats": { "kind": "command", "cmd": "python scripts/stats.py", "singleton": true },
    "draft": { "kind": "file",    "path": ".worktable/var/draft.txt" },
    "panel": { "kind": "proxy",   "target": "http://127.0.0.1:8501" }
  }
}
```

| kind | 做什么 |
|---|---|
| `static` | 返回项目目录里的文件。**默认能力，不用声明** |
| `command` | 跑一条命令，返回 stdout / stderr / exitCode |
| `file` | 读 / 写**清单里声明的那一个文件**（GET 读、POST 写）。页面上的输入（代码、草稿）靠它落盘 |
| `proxy` | 转发到项目自己的服务端口（Streamlit / 自己的后端） |
| `stream` | 长驻命令的输出流 / WebSocket |

**边界：kind 集合是插件提供的（固定几种），endpoint 实例是项目数据（任意多）。** 守住这条，插件就不会长成低代码平台——只在项目确实需要一种新的**服务端行为**时才加 kind。

### 已定：`file` 的字段、路由与边界（2026-10-15）

| 字段 | 必选 | 说明 |
|---|---|---|
| `kind` | ✅ | `"file"` |
| `path` | ✅ | 目标文件，相对**项目目录**；规范化后不许越出项目 |
| `maxBytes` | | 单次读写上限，默认 256 KiB |
| `label` | | 页面按钮文案；`GET .../api` 会带出来 |

```
GET  /worktable/<项目>/api/<名字>   → 读该文件（404 不存在 / 413 超限）
POST /worktable/<项目>/api/<名字>   → body 即文件内容，父目录自动建，回 { ok, path, bytes, mtime }
```

- **为什么需要它**：`command` 只带得回 stdout，页面里的输入（代码、草稿）没有落盘通道；也没有官方写文件 API（`workspaceFiles` 是只读的，见 `dsh-host-api.md` 第 4 节）。
- **边界与 `command` 同源**：客户端给的是**接口名**，路径只从清单读；`path` 必须落在项目目录内（body 里的 `../` 只是普通内容）。所以这是「项目作者声明过的写入点」，不是任意写。
- 写入是**整体覆盖**（不是追加、不做行级编辑）。要「只改文件的某一段」就再配一条 `command` 接口，由项目脚本读这份暂存文件去改目标文件——插件不碰项目文件的格式。
- 读也走上限（`maxBytes`）：接口文件是小文件，整段读回，不走静态托管那条流式路径。

### 已定：`command` 的字段、路由与并发（M2 第一刀，2026-10-14）

字段（`command` kind）：

| 字段 | 必选 | 说明 |
|---|---|---|
| `kind` | ✅ | `"command"` |
| `cmd` | ✅ | 命令串，shell 执行；**只能来自清单**，客户端给的是接口名不是命令 |
| `label` | | 页面上的按钮文案；`GET .../api` 会带出来 |
| `cwd` | | 相对**项目目录**，默认就是项目目录；规范化后不许越出项目 |
| `singleton` | | 默认 `true`：同一接口在跑时不叠加（返回 409 + 那个任务）。连点两下不该开出两个浏览器标签 |
| `wait` | | 默认 `false`：`true` = 宿主半等它跑完（上限 20s）直接把输出回给调用方，适合「读一次」型接口，省掉页面轮询 |

路由（全部先过 `connection.admit`）：

```
GET  /worktable/<项目>/api                → 接口清单（name / kind / label，不含命令串）
POST /worktable/<项目>/api/<名字>          → 跑；异步任务 202 {task}，wait 型 200 {task:{…,output}}
GET  /worktable/<项目>/tasks              → 任务清单（摘要，不含输出）
GET  /worktable/<项目>/tasks/<id>          → 任务详情（摘要 + output）
POST /worktable/<项目>/tasks/<id>/kill     → 先 SIGTERM 整个进程组，1.5s 后 SIGKILL
```

- 任务状态：`running` / `exited` / `killed` / `failed`；`exitCode`、`signal`、`startedAt`、`endedAt` 都记。
- 输出缓冲：每任务 64 KiB 上限，超了丢最旧的一段并置 `truncated`（页面重连后能整段回放）。
- 保留：每项目 20 个任务，超了从最旧的**已结束**任务开始淘汰；跑着的不淘汰。
- 命令 `detached` 起（自成进程组，好整组收掉）；插件卸载时把还在跑的一并收掉，不留孤儿。
- 每次执行都是新进程，永远跑脚本最新版本——中间不做内容缓存或编译。

## 页面与导航

- 页面就是普通 Web 页面（HTML/CSS/JS），放在项目目录里，**想怎么写怎么写**。
- `worktable.json` 的 `pages` 由客户端半画成**工具条下面的一行页签**（2026-10-18 实现）：读的是项目自己的 `worktable.json`（静态托管），`entry` 是页面文件、`title` 是页签文字。**没声明 `pages`（或读不到清单）就退回单页 `index.html`、不画页签**——单页项目与从前完全一样。
- 起始页仍是 `index.html`（兜底），但多页项目由页签切换，不再靠页面之间互相链接。
- 项目页面的逻辑跑在浏览器里（iframe 内），服务端只做静态托管——**项目的展示逻辑不需要工作台改代码**。
- 没有 `.worktable/` 的项目：客户端半显示空态 + 一个「让 agent 帮我建一个」的入口。

## 执行任务模型

**任务归宿主管，页面只是视图。** 照抄官方终端窗的行为（「折叠侧栏让命令继续运行，关闭标签页才请求结束进程」）。

宿主侧一个 task：

| 字段 | 说明 |
|---|---|
| `id` | 任务身份，客户端订阅用 |
| `project` / `endpoint` | 来源 |
| `cmd` / `cwd` | 实际执行的命令与工作目录 |
| `status` | `running` / `exited` / `killed` / `failed` |
| 输出缓冲 | 有上限的环形缓冲，页面重连后回放 |
| `exitCode` | 退出码 |
| 停止 | 必须能杀（一次性脚本跑飞、长驻服务要停） |

因此：刷新页面不丢输出、切走不中断、多窗口同看、agent 也能查任务状态。

**每次执行都是新进程**，所以永远跑脚本的最新版本——中间不做任何内容缓存或编译（见「已否决」）。

## 打开指令（agent → 页面）

用户说「进入用量看板 Plus 项目」「打开项目工作台」，agent 调工具 `worktable_open(project)`：

```text
agent → 工具 worktable_open(project)
      → 宿主半按目录名 / 清单标题解析项目（逐级放宽，命中多个就报歧义，不猜）
      → 取发起会话：exec.agent.id（Agent 的 id 就是 SessionId，由 agent loop 填）
      → 按会话定向，往 /worktable/events 推 { type:'open', project, title, session }
      → 该收到的那一页 → 按会话记项目 → sidebarRight.openTab('worktable') → **该会话**的正文换 iframe
```

**项目选择按会话存**（`localStorage["dsh-worktable.project:<sessionId>"]`，另有不带后缀的 `dsh-worktable.project` 只当「新会话的兜底」）。一个全局 key 会让所有会话串台：切到早先开过工作台的老会话，它会读到别的会话刚写进去的项目 —— 而且「一条 open 指令」也只能通知该会话的正文，不能全局广播给后台还挂着的其他会话正文（后者靠 `keepMounted` 一直活着，见 `dsh-client-api.md`）。

**为什么是「工具 + 事件流」**：右列布局是浏览器**本地**状态（`localStorage["dsh.sidebar-right.v1.<sessionId>"]`），宿主半没有「替你开一个 tab」的接口。所以 agent 只能**请求**，动作必须由页面自己做 —— 换来的是不挑浏览器、不需要 CDP、不需要新端口。

### 按会话定向

页面连上事件流时报出自己在看哪个会话（`GET /worktable/events?session=<id>`，来源 `uiSession.current`）；会话一变客户端就**重连**，因为 EventSource 改不了 URL。宿主半据此只推给该收到的页面。四条规则，优先精确、其次别打扰人：

| 情况 | 行为 |
|---|---|
| 知道发起会话，有页面匹配 | 只推给匹配的页面 |
| 知道会话、无人匹配、**只有一页**连着 | 推给它（覆盖「页面刚加载、还没报出会话」的窗口；只有一页也谈不上打扰谁） |
| 知道会话、多页连着但都不匹配 | **不推**，如实回报 —— 不去动正在看别的会话的人 |
| 拿不到发起会话（`exec` 无 agent） | 退回广播（旧行为），返回值里说明 |

工具返回 `{ delivered, mode, session }`，`mode` 就是上表走了哪条，好让 agent 说的话跟实际发生的事对得上。客户端另有一次同源核对（双保险；读不到自己的会话就不拦）。

**硬前提**：至少有一个页面连着 SSE。没有就没人接，工具返回 `delivered: 0`，由 agent 提示用户先打开/硬刷新页面。

**已否掉的替代做法**：客户端只过滤、宿主不筛（宿主就无法如实回报谁真收到了）；额外开一条 `POST /worktable/presence` 上报（要多一次连接 id 握手，不如重连直接）。

**安全**：`/worktable/events` 与其它路径同过 `connection.admit`，同源、带 cookie、页面同一信任层级；指令本身只是「打开哪个项目」，不含数据。

## 页面 → 会话（求助：提示 / 解析）

页面**发不了消息**：指令流是单向的（agent → 页面），宿主半也没有「以用户身份提交一轮」的接口。
所以走浏览器里那条官方链路：

```text
项目页面（iframe）
  → postMessage {type:'worktable:ping'}                       ← 点按钮先自检一次
  ← {type:'worktable:pong', build, session, service, controller}
  → postMessage {type:'worktable:ask', text}
  → 客户端半（正文/iframe 的持有者，认 event.source 就知道是哪个会话的页面）
  → ctx.get('sessions').binding(sessionId).session.prompt([{type:'text',text}], 'queue')
  → 该会话多一个 turn，agent 照常回复
  → postMessage 回 {type:'worktable:ask-result', ok, error?, session?, build}
```

- **先 ping 再发（2026-10-15 加）**：浏览器里跑的客户端半可能还是旧版（改客户端半后 `rev` 变了才作数），旧版连监听都没有，页面只能干等到超时、还不知道为什么。ping 一步把「嵌的是旧版客户端半」与「新版接了但 prompt 没回话」分开——不回话直接让用户 `Ctrl+Shift+R`，回话就把版本戳与服务探测一起报出来。ping 与 ask 的回执都带 `build`。
- **绝不静默失败**：prompt 抛错、服务读取抛错、prompt 挂住超过 8 秒，三条路各有明确回执（`.catch` 与内部定时器都不能省，少一条页面就只有「超时」可看）。
- **会话身份由 iframe 归属决定**，页面不用（也拿不到）自己报会话 id：每个会话绑定的工作台是**独立正文 + 独立 iframe**，`event.source` 一比就知道是谁。
- **文本由项目页面自己定，这一层只搬运**：宿主半与客户端半都不解析内容，只要求非空。所以前缀即模式、几个模式、叫什么，全是项目页的事（刷题项目 现在只有一个 `【工作台·核对答案】`），加模式或改字面都不用动插件。
- 服务名是 **`sessions`**（`@deepseek-ai/dsh-api-session-controller` 的客户端服务，`dsh.client.inject` 里声明）；`sessionController` 这个名字在 0.2.0-rc.2 的客户端不存在，别照着旧文档写。`binding(id)` 只对**已 materialize 过**的会话有效，拿不到就 `retainAgentScope(id)` 临时借一份、用完 `release()`。`session.prompt(content, mode, signal, requestId)` 是**位置参数**。`mode: 'queue'` = 排进下一个 turn（不打断正在跑的 turn，那是 `steer`）。
- 客户端半没更新 / 注入没生效时，页面会收到明确的错误（含服务探测结果），不会静默失败。

## 会话侧看状态：工具 `worktable_state`

页面推消息是**被动**的（用户点了才有）；agent 想**主动拉**一眼「用户现在开着哪页、刚跑了什么」，靠宿主半的第二个工具：

```text
worktable_state() → {
  pages:  [{ session, project, connectedSeconds }],     // 谁连着、在看哪个项目
  tasks:  [{ project, endpoint, status, exitCode, startedSecondsAgo, truncated, output }],  // 最近 8 条，带输出尾巴
  projects: [...],                                       // 带工作台的项目
  message: "连着工作台的页面：1 个，在看 刷题项目；最近任务 2 条（最新的是 刷题项目/run exited）。…"
}
```

- **会话 ↔ 项目**这一对：页面在 SSE 连接上带 `?session=<id>&project=<名>`（会话或项目任一变了就重连，EventSource 改不了 URL）。宿主半因此知道「哪一页在看哪个项目」，`worktable_open` 的定向也继续用同一个 session。
- **「页面刚跑了什么」**不用页面另报：任务本来归宿主管（`run` / `inject` / `save-answer` 都是任务），输出缓冲就在宿主半内存里，工具直接读它——这正是「你第 2 个样例挂了」这类回答的来源。
- **页面里显示的内容**（题面、代码）**不进这个工具**：那是项目文件（`answers/`、`problems/` 等），agent 直接读文件更准、也不受页面状态影响。工具只回答「连接与任务」。
- `project` 来自 URL，只当**给人看的标签**：进来时削掉斜杠并限长，避免把 URL 里的东西原样回显到别处。

## 变更可见

| 问题 | 做法 |
|---|---|
| 服务端 | handler 每次请求读盘，改完即时。响应头 `Cache-Control: no-store` |
| 已加载的 iframe 不会自己重载 | 宿主 `fs.watch` + SSE 推给客户端 |
| 清单变了，导航要跟着变 | 客户端半重读清单，不重载 iframe |

**默认不自动重载页面**（用户可能正看着 agent 改、或填了一半输入），给「页面有更新，点击刷新」提示条，可关。

**SSE 事件推「路径」不推「重载」**：`{ changes: ["index.html", "output/result.json"] }`，由页面自己决定局部更新还是整页刷新。与「工作台提供能力、怎么显示归项目」一致。

## 两层「服务」，别混

| | 谁提供 | 放哪 |
|---|---|---|
| 工作台的**基础服务**（托管 / 列项目 / 执行 / 推送 / 读写文件） | 工作台插件 | **挂在 DSH Web 里** |
| 项目**自己的服务端逻辑**（Python 数据处理、真后端） | 项目自己 | **项目自己起**，工作台 `proxy` 或 embed 它 |

Streamlit / uvicorn / Flask 属于第二类，不该由工作台托管。

## 已否决的方案与理由

| 方案 | 为什么否 |
|---|---|
| 每项目注册一条路由 | 加项目要重启 DSH Web |
| 独立起一个 Web 服务 | 跨源、端口、生命周期、鉴权四道题都要重答；同源红利全丢。而工作台服务端逻辑本来就极小 |
| 适配官方 `sidebar.workspaces`（左列浏览区） | `single` 座位零和，必须禁用官方 `ui-workspace` 并重做会话导航 |
| 左列放 iframe | 264–420px，塞不下页面 |
| 清单驱动**控件渲染器**（控件集合可扩展） | 每来一个需求就要加控件，最终长成低代码平台。改成「页面自己做，工作台只托管」 |
| 项目接口＝注册的路由 | 加/删接口要重启 |
| 对脚本内容做缓存或编译 | 会跑旧版本，违背「点击即当前磁盘版本」这条不变式 |

官方全局面板（`sidebar.panellist` + `main`）没被否决，只是**不适合当工具承载面**：它占主列会顶掉会话视图。多会话状态总览那类「看一眼就走」的页面适合它，不是当前需求。

## 开发顺序

| | 内容 | 验证什么 |
|---|---|---|
| **M0 骨架** | 宿主半一条前缀路由 + 静态托管；客户端半右列 iframe；一个手写的 `.worktable/index.html` | 座位能用、静态托管通、改文件即时可见 |
| **M1 清单与导航** | 解析 `worktable.json`，导航 + 页面切换，空态 | 数据驱动成立 |
| **M2 执行** | `endpoints` + `command` kind + 任务模型（id/状态/输出缓冲/停止）+ 按钮控件 | 🟡 宿主半与任务模型已通（2026-10-14，测试覆盖 spawn/kill/截断/409）；页面按钮是项目页自己画的；任务输出走轮询，SSE 推送归 M3 |
| **M2+ `file` kind** | `file` kind：读 / 写清单声明的项目文件（GET 读、POST 写，越界 400、超限 413） | ✅ 宿主半已通（2026-10-15，刷题项目 的「页面写代码」在用） |
| **M3 变更可见** | SSE 推送 + 「有更新」提示条 | 编辑→看见 |
| **M4 更多 kind** | `proxy`、`stream` | 项目自己的服务接入 |
| **打开指令**（先做了，不在 M 序列里） | 工具 `worktable_open` + 挂载级 SSE + 客户端半 `openTab` | 用户一句话 → 页面自己切过去 |

M0 之前的探针已跑完（结论见「已由探针验证」）。

## 已定：项目页面 = 可信

工作台页面放在**同源 iframe** 里，项目页面因此持有**操作员权限**（可读父页面 DOM、可以你的身份调 `/api` RPC）。这是**明确接受的契约**，不是疏漏：

- 同源是被官方鉴权逼出来的（不透明 `sandbox` → `Origin: null` → 围栏 403）。
- 信任层级与「点按钮执行项目脚本」一致——那本来就是 DSH 进程用户权限的任意代码执行，`dsh-host-api.md` 第 5 节已写明。
- **但触发方式不同**：脚本是「点击才跑」，页面是「打开就跑」。所以信任单位是**项目目录**，不是某一次点击。

**推论（写进项目规则）**：打开来历不明项目的工作台页面 = 让对方以你的身份运行。要隔离就得改成「不透明 `sandbox` + 客户端半申请一次性项目令牌、宿主半自校验 HMAC」，那是后续独立的升级项。

## 待确认

- **`proxy` / `stream` 两种 kind 的字段**（`static` 与 `command` 已定，见上）。
- **导航的形态**：右列内嵌一个自绘导航条，还是纯靠每个项目的 `index.html` 自己画？
  - 已定（2026-10-18）：**客户端半读 `pages` 画页签**（工具条下面一行，`region=tab`，`value` 是 `id`、`entry` 是 iframe 路径）。`pages` 声明了多页才画；单页项目不画页签、行为与从前一致。清单改完点「列表」重读（不做自动重读）。
  - 早先的现状记录（2026-10-17，页签之前）：客户端半**固定加载 `<项目>/index.html`**，`pages` 没被消费；当时要在工作台里并排两页，只能用两个工作台项目——那条路已废（`mimo-speed` 已撤回 `dsh-metrics-plus`，改用页签）。

已定（2026-10-14）：`worktable.json` 里 `command` 的字段、路由与并发语义；并发默认**按接口单飞**（`singleton: true`）。

## 已验证 / 还没验

### 已实测（2026-10-14，DSH 0.2.0-rc.2）

- [x] **`/worktable/*` 是否受官方访问控制保护 → 完全不受，必须自己调 `connection.admit(req)`。** 实测：伪造 `Host` 打自家路由 200、打官方 `/api` 403；无 cookie 打自家路由 200、官方 401。`admit()` 是公开 API，复用即可拿到同等防护，**不用自带 token**。顺带确认 fence 会拒 `Origin: null` 与 `Sec-Fetch-Site: cross-site`。
- [x] **前缀路由与官方 fallback 的交互 → 无冲突。** 匹配是「先查 exact 表，再最长前缀胜出」，且带路径段边界（`/worktableX` 不匹配 `/worktable`）。fallback 属于 `frontend-static`，只服务前端 dist、对未知路径 404，不会抢 `/worktable/*`。
- [x] **事件流传输 → SSE**（`registerUpgrade` 只有精确路径，没有前缀版）。实测经前缀路由连续心跳 345 秒无中断，跨过 Node `requestTimeout` 默认的 300 秒。
- [x] **客户端半在右列的座位 → 自注册 tab 类型**（`sidebarRightTabs.register` + `sidebar.right.pane.tab` keyed 座位，key = 实现 id）。实测座位出现、iframe 能加载、同源鉴权链通（页面里从 iframe 调宿主半拿到 200）。

### 已验证（2026-10-15）
- [x] **会话上报 + 项目上报端到端**：真实 GUI 里硬刷新后，`worktable_state` 报出「1 个页面在看 刷题项目」——`uiSession.current` 读得到、`?session=`/`?project=` 上报链路通。
- [x] **`worktable_state`**：单测 3 项 + 真实调用各一次（任务输出尾巴、URL 里斜杠被削、页面报项目）。
- [x] **`file` kind**：页面点「保存」（写草稿 → 脚本认领）在真实 GUI 里逐字节验证过；2026-10-15 起改成**手动保存**（原来编辑停顿 1.2 秒自动落盘，用户嫌太频繁），自动那档的行为也实测过（输入后等 2.5 秒不落盘）。
- [x] **页面 → 会话（求助）端到端（真 GUI）**：2026-10-15 用 CDP 把 GUI 开在同机 Edge 里跑通——页面侧（按钮/消息文本/状态行/按钮复位，无 console 报错）+ 客户端半（`ping` 返回版本戳与 `sessions`/`prompt` 探测；真发一条拿到 `ok:true`，该轮真的排进了会话）。**排错要点**：浏览器里跑的客户端半可能还是旧版（`rev` 变了才作数），所以页面点按钮前先 `ping`，不回话就直接说「客户端半是旧版，Ctrl+Shift+R」。

### 还没验的（**别当成已验**）

- [ ] **打开指令「按会话定向」的端到端**。宿主侧四条规则有单测覆盖（`test/host.mjs` 里 6 项），页面侧的会话上报**已确认读得到**（真 GUI 里 `__dshWorktable.session()` 有值、`worktable_state` 报得出「哪个会话在看哪个项目」）；还缺的是**多会话**那一半：开两个停在不同会话的页面，让 agent 打开一次工作台，看是不是只有一个切过去，以及会话切换时 `subscribe` 是否真触发 SSE 重连。
  - 验法：用 `tmp/askbench/` 那套 CDP 探针（`node probe-gui.mjs`）开第二个 GUI 标签页，切到别的会话再跑一次。
  - 读不到也不会坏：客户端会报空会话，宿主半退到「只有一页时照常、多页时谁也不动」的兜底规则。

### GUI 是可驱动的（2026-10-15 更正）

之前记的「本工作区没有可驱动的 GUI 浏览器」是**错的**：`dsh web`（:3080）跟浏览器的调试端口在同一个网络里，**用同机 Edge 的 CDP 就能开 GUI 标签页**，而且和用户自己的浏览器共享 cookie，所以看得到真实会话、真实右栏。改客户端半的验证不必再靠「本地测试台扮演客户端半」——直接硬刷新 GUI 标签页（`Page.reload {ignoreCache:true}`）就能跑真的。注意：`__dshWorktable.open()` 要求当前有会话面（停在首页时会报 `sidebarRight: no session surface is mounted`），要等 `__dshWorktable.session()` 非空再开。

**驱动 GUI 的前置礼节（2026-10-15 用户投诉后定）**：这是**用户自己的浏览器**，不是我们的沙箱——开标签页一律走 `Target.createTarget {background: true}`（`cdp.mjs new` 已是默认，MCP 的 `new_page` 与老 `PUT /json/new` 都是前台开页，别用），自己开的用完关掉；能 `attach()` 复用既有标签页就别开。理由、验证数据与「后台页被节流」的边界见 [`../../dsh-browser-cdp/docs/scripts.md`](../../dsh-browser-cdp/docs/scripts.md) 的「开标签页」一节。
