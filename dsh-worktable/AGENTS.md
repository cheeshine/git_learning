# dsh-worktable — DSH 项目工作台

## 目标

在 DSH Web 的右列给每个项目一个常驻的工作台页面：显示什么、怎么显示由项目目录里的**数据**定义，工作台只提供入口和承载。

**架构已定；M0 骨架已跑通**（见 `README.md` 现状表）。架构见 `docs/design.md`。

## 规则

- **宿主半零依赖**（最危险的一条）。插件经软链挂载后 Node 按 **realpath** 解析，裸导入 `@deepseek-ai/*` 或 `send` 之类会解析失败，进而让**整个 profile 加载失败**（重启起不来 / 热重载静默保留旧树）。只用 `node:*` 内置模块 + 相对导入。要裸导入就得往 `/home/<user>/workspace/node_modules/@deepseek-ai/` 补软链。详见 `docs/dsh-host-api.md` 第 8 节。
- **每个请求先过 `connection.admit(req)`**。`ctx.webServer.register` 注册的路由**不受任何官方保护**（实测伪造 Host → 200）。漏这一步 = 把项目接口暴露给局域网。
- **客户端半手写、不建构建**：`lib/client.js` 用 `window.__ModuleLoader__.load` 握手 + `require('react')` + `React.createElement`（不能写 JSX）。只有基座白名单里那 8 个模块能 `require`。
- **页面 → 会话只有一条路**：页面 `postMessage` → 客户端半认 `event.source` 找到「这页属于哪个会话」→ **`sessions` 服务**（不是 `sessionController`，那个客户端服务名不存在）→ `ctx.get('sessions').binding(sessionId).session.prompt([{type:'text',text}], 'queue')`，与官方聊天框 `conversation.send()` 同一条路（签名是**位置参数** `prompt(content, mode, signal, requestId)`，别写成对象）。宿主半没有「以用户身份提交一轮」的接口，别在那儿找。客户端半要用它得在 `package.json` 的 `dsh.client.inject` 里加 `@deepseek-ai/dsh-api-session-controller`（**客户端半**的注入声明，硬刷新即生效）。协议、ping 自检与「绝不静默失败」的约定见 `docs/design.md`「页面 → 会话」。
- **两个工具，方向相反**：`worktable_open`（agent → 页面：切项目）与 `worktable_state`（agent 拉：会话↔项目 + 最近任务输出）。状态工具**只报连接与任务**，页面里显示的内容一律不进它——那些在项目文件里，agent 直接读文件更准。要让它知道「页面在看哪个项目」，页面得在 SSE 上带 `?project=`（客户端半在项目变化时重连）。
- **清单里能开卡片的信息**：`title`（卡片标题）、`description`（一句话介绍，卡片上最多两行）、`pages`（页数，多于 1 才有小徽章）、`pin: true`（置顶）。这些都由 `listProjects()` 读 `worktable.json` 后随 `/worktable` 回包发出，卡片墙与下拉同源。
- **项目排序**：`worktable.json` 里写 `pin: true` 的项目排在项目列表最前（`listProjects` 先按 pin 再按目录名；本项目自己钉在第一位，页面卡片墙与下拉同序）。排序是宿主半做的，客户端半只按返回顺序画。
- **本项目自己的页面 = 项目卡片墙（2026-11-27 改）**：`dsh-worktable/.worktable/index.html` 从「通道总览」改成项目卡片列表——页内 `GET /worktable` 拿 `{name,title}`，点卡片 `postMessage({type:'worktable:open-project', project})` 给宿主；客户端半在 `WorktableBody` 里校验项目存在后 `setProject`（回执 `worktable:open-project-result`），所以切项目不用重启、也不改页面 URL。页面单独打开（无父窗口）时退化成直接跳 `/worktable/<项目>/`。**别把项目列表做成客户端半的独立首页**（用户明确否掉过）。
- **项目选择器：`value` 是目录名、标签是 `worktable.json` 的 `title`**（2026-10-18 改）。目录名是所有逻辑的键（`?project=`、`localStorage`、`worktable_open` 解析），标题只是给人看的——`title` 缺省/空白回落目录名；**同名标题不影响工作**（value 仍是目录名）。改的是客户端半，硬刷新即生效（`CLIENT_BUILD` 记得跟着改）。
- **页签 = 清单里的 `pages`**（2026-10-18 实现）。客户端半 `fetchPages()` 直接读 `${MOUNT}/<项目>/worktable.json`（**静态托管，宿主半不为它加接口**；带 `?t=` 剥缓存），把 `pages` 画成工具条下面的一行页签；`entry` 缺失/重复 id 的项跳过，清单读不到就退回单页 `index.html`（**那时不画页签**——单页项目保持原样）。- **页面请求切页的查询串要跟着页签活（2026-10-26 补坑）**：`setPageId` 之后下面那个挂载 effect 会把 `src` 重算一遍，**若不带查询串就把 navigate 设的值当场覆盖成干净地址**（现象：跳到核实页了，但页面上没有那条线索）。所以查询串单独存一份 `pageQuery`（`{project, map:{pageId: query}}`），effect 拼地址时带上它；**手点页签时清空这份 map**——手点代表想看那一页的常态（例如「核实」的最新记录）。
- **页面请求切页：`postMessage({type:'worktable:navigate', path, query})`（2026-10-26 加）**。页面**不许自己 `location.href`**——那样只换 iframe 里的内容，工具条还停在旧页签上（用户实测就是这个问题）。正确姿势：页面报「哪个 entry + 什么查询串」，宿主按 `pages` 找到对应页、把带参数的 `src` 写进挂载表并 `setPageId`，回执 `worktable:navigate-result`（`{ok, page}`）。`path` 是 `worktable.json` 里的 `entry`，不是相对路径。页面单独打开（没有父窗口）时才退化成自己跳。
**页签保活（2026-10-26 改）**：访问过的页各挂一个 iframe，非当前页 `display:none`——切页签**不再重建** iframe，页面里的选择 / 日志 / 已取到的数据都还在；`key` 仍是 `项目\nentry`（同页复用），换项目时整表清空，清单里删掉的页随即摘掉。`nonce`（「刷新页面」）只更新**当前页**的 `src`，别的页不动。**清单改完点「列表」重读**（客户端半只订阅挂载级 SSE 的 `open` 指令，没有自动重读 per-project 变更）。
- **工作台 tab 声明了 `keepMounted: true`**：切走会话时正文留在后台挂载（不声明的话，官方右栏会 retire 那份视图 → React 卸载 → iframe 销毁，切回来等于整页重载）。代价是**每个开过工作台的会话各留一个活着的 iframe**，它在后台仍会轮询；嫌费内存就删掉这个字段，行为退回「切回即重载」。
- **项目选择按会话存，归档/消失即清**：`localStorage["dsh-worktable.project:<sessionId>"]`，不带后缀那份只当「新会话兜底」。`pruneStoredProjects()` 在 `sessions.list` / `workspaces.list` 失效时删掉**已归档或已不存在**的会话的键（读不到状态就不删，宁可留着）。别再退回单个全局 key——那会让所有会话串台（2026-10-14 的 bug）。模块作用域里没有 `ctx`，要用的服务必须在 `apply(ctx)` 里捕获。
- **别把项目内容变成代码**：项目的接口是 `worktable.json` 里的数据，不是注册的路由。DSH 的路由表里永远只有那一条 `/worktable` 前缀。这条不守，加个接口就要重启 DSH Web。
- **项目接口只跑清单里声明过的命令、只写清单里声明过的路径**：`/worktable/<项目>/api/<名字>` 收的是**接口名**，命令串（`command`）与文件路径（`file`）都只从该项目的 `worktable.json` 读——客户端给不了任意命令、也写不到声明之外的文件。`events` / `api` / `tasks` 是项目级保留段名，项目里别拿它们命名文件。任务模型（输出上限、保留数、`singleton` / `wait` 语义）写在 `docs/design.md` 的「已定」小节，改行为先改那节。
- **「让页面做点什么」= 工具 + 事件流，不是宿主操纵 UI**：宿主半注册工具（现有 `worktable_open`），经挂载级 SSE `/worktable/events` 把指令推给页面，页面自己动手（`openTab` + 换项目）。所以不依赖 CDP、不挑浏览器；代价是**页面必须连着 SSE**（没开页面时工具返回 `delivered: 0`，让用户先开/硬刷新页面）。加新指令照这个模子，别在宿主里碰 UI。
- **一条指令只该动该动的那个页面**：多页面/多设备同时开着时，全局广播会互相打扰。定向靠两个 id 对上 —— 宿主侧 `exec.agent.id`（就是 SessionId，agent loop 填的），页面侧 `GET /worktable/events?session=<id>` 上报自己在看哪个会话（来源 `uiSession.current`，**会话一变就重连**，EventSource 改不了 URL）。拿不到会话才退回广播，并且**返回值要如实说明走了哪条规则**（`mode`），别让 agent 的话跟实际发生的事对不上。
- **注册工具要手写定义，不 import `defineTool`**：`ctx.tools.register({name, description, parameters: <JSON Schema>, output: {schema, render}, execute})` 就够（`defineTool` 只是把参数规格转成 JSON Schema）。零依赖是第一条规则，别为了少写十行引入解析风险。注册用 `ctx.inject(['tools'], …)`，disposer 必须进 `effect`，否则热重载撞重复注册。
- **路由要少而稳，内容要多而活**（理由见 `dsh-host-api.md` 第 7 节）。
- **改完先离线校验再谈验证**：`dsh --profile web --dump-config`（exit 0 = patch 合法、insert 被识别），别拿崩掉的 `dsh web` 试错。
- **自研前先找官方件，再搜生态**：生态搜索用 `curl -s "https://api.github.com/search/repositories?q=deepseek+harness+plugin&sort=stars&order=desc&per_page=30"`（`topic:dsh-plugin` 是噪音）。
- **参考实现要取证不靠印象**：官方客户端 `lib/client.js` **未压缩**，直接读比翻文档快。
- **改 DSH 本体**（`~/.npm-global/lib/node_modules/@deepseek-ai/dsh/`）需先向用户确认；只读探查不限。
- 界面改动完成必须回到 http://127.0.0.1:3080 刷新验证，说明「什么能用了」。
- 装/卸插件、改 `~/.dsh` 先确认。

## 契约：项目页面 = 可信

工作台页面放在**同源 iframe** 里，项目页面因此持有**操作员权限**（可读父页面 DOM、可以用户身份调 `/api` RPC）。这是明确接受的契约：

- 同源是被官方鉴权逼出来的 —— 不透明 `sandbox` 会让请求带 `Origin: null`，被围栏 403。
- 信任层级与「点按钮执行项目脚本」一致，但**触发方式不同**：脚本点击才跑，页面打开就跑。所以信任单位是**项目目录**。
- **打开来历不明项目的工作台页面 = 让对方以你的身份运行。** 要隔离得改成「不透明 `sandbox` + 一次性项目令牌」。

## 文档指针

- `docs/design.md` — 架构、数据模型、执行任务模型、已否决的方案、开发顺序（M0–M4）、待定项
- `docs/implementation.md` — 可复刻实现指南：平台 API 速查 + 数据模型/协议规范 + 实现步骤 + 陷阱清单（另一 agent 凭它能实现同款）
- `docs/dsh-client-api.md` — 客户端侧实测（座位表 / 基座模块白名单 / 右栏 tab 三件套注册）
- `docs/dsh-host-api.md` — 宿主侧实测（`ctx.webServer` / `dsh-resource://` / `workspaceFiles` 只读 / 终端 / HMR）
- `docs/prior-art.md` — 同类项目与可抄清单

## 环境

- DSH 0.2.0-rc.2，web profile，GUI http://127.0.0.1:3080
- 本插件已挂载（2026-10-17 起是 profile bundle）：本目录 `cordis.patch.yml` insert `id: worktable` + `package.json` 的 `dsh.bundle.patch`；profile 里以 `link:` 指向本目录并登记进 `dsh.profile.bundles` → 插件页可见、可 enable/disable。
- **挂/拆插件不用重启 `dsh web`**：改 `cordis.patch.yml` 会被 `dsh-hmr` 监听并热应用（实测热卸载 9 秒、热挂载 11 秒）。**加插件要重启**这条老印象是错的。
- 宿主半**源码**改动仍要重载该插件（`hmr.config.root` 默认空集）：改 `~/.dsh/profiles/web/cordis.patch.yml` 里 `hmr` 的 `root` 加上本目录，或在插件页把本 bundle/行开关一次强制重挂。详见 `dsh-host-api.md` 第 6 节。
- 客户端半改动：浏览器**硬刷新**即生效（`dsh-client-modules` 每次请求读盘）。
- 本工作区现成的宿主半参考：`dsh-metrics-plus/lib/index.js`（`ctx.effect(() => ctx.webServer.register(...))` 的正确写法）
