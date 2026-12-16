// dsh-worktable — 浏览器半（客户端插件 bundle）。
//
// 在右列注册一个 tab 类型 `worktable`，正文 = 一个项目选择器 + iframe。
// 页面内容全部来自宿主半的静态托管（`/worktable/<项目>/…`），这里只做承载。
//
// 为什么手写、不建构建：本工作区既定模式（软链挂载 + 浏览器硬刷新即生效）。
// 代价是不能写 JSX，只能用 React.createElement；换来的是没有构建步骤。
//
// 结构参照官方 dsh-client-ui-sidebar-files 的三件套（只取前两件）：
//   1. ctx.sidebarRightTabs.register(definition)   —— 类型是什么
//   2. ctx.slots.register('sidebar.right.pane.tab', Body) —— 正文

window.__ModuleLoader__.load({
	id: 'dsh-worktable',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

		const React = require('react');
		const h = React.createElement;

		// 模块级 inject 等的是**服务名**（package.json 里 dsh.client.inject 等的是包名，两者不同）
		const inject = ['slots', 'sidebarRightTabs', 'sidebarRight'];

		/** 实现身份，全局唯一；正文 seat 的 key 用它。 */
		const TAB_ID = 'dsh-worktable';
		/** 类型判别符：ctx.sidebarRight.openTab('worktable') 用的名字。 */
		const TAB_KIND = 'worktable';
		/**
		 * 客户端半的版本戳：页面**先 ping 一次**，拿它区分「嵌的是旧版客户端半」与「新版但没回话」。
		 * 改这个文件就顺手改它（排错时全靠它认人）。
		 */
		const CLIENT_BUILD = '2026-12-14.01';
		/** 一条求助最多等多久：prompt 挂着不返回时，也得给页面一个明确交代，不能静默。 */
		const ASK_TIMEOUT_MS = 8000;
		/** 宿主半的挂载点。 */
		const MOUNT = '/worktable';
		/** 项目选择**按会话存**：一个全局 key 会让所有会话串台（切到老会话会变成新会话刚选的项目）。 */
		const STORE_PREFIX = 'dsh-worktable.project:';
		/** 没按会话存过时的兜底 = 最近用过的那个（新会话开工作台不用重新选一次）。 */
		const STORE_LAST = 'dsh-worktable.project';
		/** 由 apply 注入的「现在在看哪个会话」读取器。 */
		let readSessionId = () => '';
		/** 由 apply 注入的客户端根上下文（模块作用域里的清理逻辑要用它读服务）。 */
		let clientCtx = null;

		/**
		 * 工具条样式。
		 *
		 * 必须走 CSS 而不是内联样式：原生 `<select>` 的下拉弹层由浏览器用 **UA 样式**画，
		 * 只认 `color-scheme`，不认我们的内联颜色。而 DSH 的深色只挂在
		 * `body[data-ds-dark-theme]` 上 —— 主题插件里的 `colorScheme` 字段只用来挑 token 值，
		 * **从没写进 DOM 的 `color-scheme`**。所以不显式声明的话，弹层会按浅色渲染：
		 * 浅底 + 我们继承来的浅色文字 = 看不清。
		 *
		 * 放 CSS 还有个好处：`body[data-ds-dark-theme]` 选择器让主题切换自动生效，不需要重渲染。
		 */
		const STYLE = `
/*
 * 工具条高度是**对齐量**，不是手感：中栏头部 min-height 76px、右边线 .5px（--dsw-alias-border-l3），
 * 右栏正文从页签条底部 38px 开始（页签条 28px 高 + 10px 上内边距）。
 * 所以这里必须占到 38px（border-box，含那条 .5px 线），两条线才在 y=75.5 连成一条。
 * 用 padding 撑高会随字号/行高漂 1px，别改回去。
 */
.dsh-worktable-bar {
  display: flex; align-items: center; gap: 8px;
  box-sizing: border-box; height: 38px; padding: 0 8px; flex: 0 0 auto;
  border-bottom: .5px solid var(--dsw-alias-border-l3);
}
.dsh-worktable-bar select,
.dsh-worktable-bar button {
  font: inherit; font-size: 12px; border-radius: 6px; cursor: pointer;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l2);
  color-scheme: light;
}
.dsh-worktable-bar select { flex: 1 1 auto; min-width: 0; padding: 3px 6px; }
.dsh-worktable-bar button { flex: 0 0 auto; padding: 3px 9px; }
.dsh-worktable-bar select option {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-worktable-bar button:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-worktable-bar select:focus-visible,
.dsh-worktable-bar button:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 1px; }
body[data-ds-dark-theme] .dsh-worktable-bar select,
body[data-ds-dark-theme] .dsh-worktable-bar button { color-scheme: dark; }
/*
 * 页面容器同样要声明 color-scheme。项目页面在 iframe 里**看不到外壳的主题**：
 * DSH 的深色只挂在 body 属性上，没写 color-scheme 属性，所以 iframe 内的
 * prefers-color-scheme 会跟随操作系统，而不是 DSH 的设置（OS 浅色 + DSH 深色 = 页面白一块）。
 * 把 color-scheme 写在 iframe 元素上，浏览器会把它作为**被嵌文档的首选配色**传下去，
 * 项目页面就能用普通的 prefers-color-scheme 正确地判断深浅色。
 */
/*
 * 页签条：清单里声明了多页（worktable.json 的 pages）时画在工具条下面。
 * 视觉上用「下边线 + 选中页压住那条线」的常规 tab 造型，颜色全走 DSH token（主题切换自动生效）。
 */
.dsh-worktable-tabs {
  display: flex; align-items: stretch; gap: 2px; flex: 0 0 auto;
  padding: 0 8px; overflow-x: auto;
  /*
   * 放不下时仍然能横向滚（有的项目 12 个页签要靠它），但不画那条滚动条：
   * 经典滚动条自己占一行高度，把页签条顶粗，看着像多出一个没用的控件。
   * 滚轮 / 触控板横向滑动照旧，高度不变，所以不影响上面那条 38px 对齐量。
   */
  scrollbar-width: none;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-worktable-tabs::-webkit-scrollbar { display: none; }
.dsh-worktable-tab {
  font: inherit; font-size: 12px; cursor: pointer;
  padding: 6px 10px; margin-bottom: -1px;
  color: var(--dsw-alias-label-secondary);
  background: transparent; border: 1px solid transparent; border-bottom-color: var(--dsw-alias-border-l2);
  border-radius: 6px 6px 0 0;
}
.dsh-worktable-tab:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.dsh-worktable-tab.is-active {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l2);
  border-bottom-color: var(--dsw-alias-bg-layer-2);
}
.dsh-worktable-tab:focus-visible { outline: 2px solid var(--dsw-alias-link); outline-offset: 1px; }
/*
 * 项目改名/删除的提示条：说清楚「刚才那个项目没了」，别让用户以为页面自己乱跳。
 */
.dsh-worktable-notice {
  flex: 0 0 auto; padding: 5px 9px; font-size: 12px;
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
.dsh-worktable-frame { color-scheme: light; background: var(--dsw-alias-bg-base); }
body[data-ds-dark-theme] .dsh-worktable-frame { color-scheme: dark; }
`;

		/**
		 * 读宿主半的项目列表。
		 * 返回 `{ name, title }`：`name` = 目录名（选择器的 value、所有逻辑的键），
		 * `title` = `worktable.json` 里的项目标题（给人看的标签，缺省回落目录名）。
		 */
		async function fetchProjects() {
			const res = await fetch(MOUNT, { headers: { accept: 'application/json' } });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const body = await res.json();
			return Array.isArray(body.projects)
				? body.projects.map((row) => ({
						name: row.name,
						title: typeof row.title === 'string' && row.title.trim() !== '' ? row.title.trim() : row.name
					}))
				: [];
		}

		/**
		 * 读一个项目的页面清单（`worktable.json` 的 `pages`），画页签用。
		 *
		 * 走静态托管读项目自己的清单文件（`/worktable/<项目>/worktable.json`），宿主半不用为它加接口。
		 * 读不到 / 没声明 `pages` / 声明不合法 → 退回单页 `index.html`（页签这时候不画），
		 * 也就是「清单坏了不该让项目打不开」这条老规矩。
		 * 带 `?t=` 是缓存剥壳：清单改完点「列表」就能看到新页签，不用等浏览器缓存过期。
		 * @param project - 项目目录名。
		 * @returns `{ id, title, entry }[]`，至少一项。
		 */
		async function fetchPages(project) {
			const fallback = [{ id: 'home', title: '首页', entry: 'index.html' }];
			if (project === '') return fallback;
			try {
				const res = await fetch(`${MOUNT}/${encodeURIComponent(project)}/worktable.json?t=${String(Date.now())}`, {
					headers: { accept: 'application/json' }
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const body = await res.json();
				const raw = Array.isArray(body?.pages) ? body.pages : [];
				const pages = [];
				for (const [index, item] of raw.entries()) {
					if (item === null || typeof item !== 'object') continue;
					const entry = typeof item.entry === 'string' ? item.entry.trim() : '';
					if (entry === '') continue; // 没有 entry 的页签点了也没东西看，直接不画
					const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : `page-${index}`;
					const title = typeof item.title === 'string' && item.title.trim() !== '' ? item.title.trim() : entry;
					if (pages.some((page) => page.id === id)) continue; // id 撞车就跳过后面那个（key 不能重复）
					pages.push({ id, title, entry });
				}
				return pages.length > 0 ? pages : fallback;
			} catch {
				return fallback;
			}
		}

		// ── 「打开工作台」指令（宿主半 → 页面） ──────────────────────────
		// agent 调 `worktable_open`，宿主半经 /worktable/events 推一条指令下来，
		// 页面负责真的把右列切过去 —— 动作发生在页面里，所以跟哪个浏览器无关。

		/** 正文组件挂载时登记的「换项目」监听器：**按会话分组**（一条指令只该动它自己那个会话）。 */
		const openListeners = new Map();
		/** agent 指定、但正文还没挂载的项目：按会话记着，挂载后照它初始化。 */
		const openRequest = new Map();
		/** 由 apply 注入的「把右列切到工作台」动作。 */
		let focusWorktable = () => {};

		/**
		 * 每个会话的工作台正文当前在看的项目（正文挂载/换项目时更新）。
		 * 指令流把它带在 `?project=` 上——宿主半据此报出「哪个会话开着哪页」（工具 `worktable_state`）。
		 */
		const projectBySession = new Map();

		/** 换项目后请指令流重连一次（拿不到会话就不动）。由 apply 里赋值。 */
		let reportPresence = () => {};

		/** 按会话取项目选择；没存过 / 读不到 → null。 */
		function storedProject(session) {
			if (session === '') return null;
			try {
				return localStorage.getItem(STORE_PREFIX + session);
			} catch {
				return null;
			}
		}

		/** 全客户端最近用过的项目（新会话的兜底：不用每次重新选）。 */
		function lastProject() {
			try {
				return localStorage.getItem(STORE_LAST);
			} catch {
				return null;
			}
		}

		/** 记下某会话的项目选择：本会话一份 + 全局兜底一份。 */
		function rememberProject(session, project) {
			if (session === '' || project === '') return;
			try {
				localStorage.setItem(STORE_PREFIX + session, project);
				localStorage.setItem(STORE_LAST, project);
			} catch {
				// 隐私模式之类写不进去：只是记不住选择，不影响本次使用
			}
		}

		/**
		 * 清掉没用的项目键：**会话已归档、或已经不在了**的那些。
		 *
		 * 归档不是删除——会话还能取消归档回来，但那时的**项目选择**没有留着的价值：
		 * 它已经被移出视线，留着只会让 localStorage 一直堆（会话量数百、约半数已归档）。
		 * 拿不到必要状态时一律**不删**（读不到 ≠ 没有），宁可留着也不误删当前会话的选择。
		 *
		 * @returns 这次删掉的键数。
		 */
		function pruneStoredProjects() {
			try {
				const sessions = clientCtx?.get('sessions')?.list?.getSnapshot?.();
				// 列表还没就绪（phase=pending）：分不清「一个会话都没有」和「还没读到」
				if (sessions === undefined || sessions.phase === 'pending') return 0;
				const live = Array.isArray(sessions.ids) ? sessions.ids : Object.keys(sessions.byId ?? {});
				if (live.length === 0) return 0;
				const archived = clientCtx?.get('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds;
				const alive = new Set(live);
				const gone = new Set(Array.isArray(archived) ? archived : []);
				const doomed = [];
				for (let index = 0; index < localStorage.length; index += 1) {
					const key = localStorage.key(index);
					if (key === null || !key.startsWith(STORE_PREFIX)) continue;
					const session = key.slice(STORE_PREFIX.length);
					if (!alive.has(session) || gone.has(session)) doomed.push(key);
				}
				for (const key of doomed) localStorage.removeItem(key);
				return doomed.length;
			} catch {
				return 0;
			}
		}

		/** 登记一个监听器（只收本会话的指令），返回退订函数。 */
		function subscribeOpen(session, listener) {
			let set = openListeners.get(session);
			if (set === undefined) {
				set = new Set();
				openListeners.set(session, set);
			}
			set.add(listener);
			return () => {
				set.delete(listener);
				if (set.size === 0) openListeners.delete(session);
			};
		}

		/**
		 * 收到一条「打开」指令：记住项目 → 切到工作台 → 通知**该会话**的正文换项目。
		 * 多会话同时开着工作台时，别的会话照旧看自己的项目（这条以前是全局广播，会串台）。
		 * @param command - SSE 负载，形如 `{ type: 'open', project, title, session }`。
		 */
		function handleOpenCommand(command) {
			const project = typeof command?.project === 'string' ? command.project : '';
			if (project === '') return;
			// 指令带的会话优先（宿主半填的）；没有就按当前前台会话算
			const session = typeof command?.session === 'string' && command.session !== '' ? command.session : readSessionId();
			openRequest.set(session, project);
			rememberProject(session, project);
			try {
				focusWorktable();
			} catch (error) {
				console.warn('dsh-worktable: 打开右列失败', error);
			}
			for (const listener of [...(openListeners.get(session) ?? [])]) listener(project);
		}

		const S = {
			root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, font: 'inherit' },
			// 配色交给 .dsh-worktable-frame（要按 data-ds-dark-theme 切），这里只管布局
			frame: { flex: '1 1 auto', width: '100%', border: '0', minHeight: 0 },
			note: { padding: '16px', fontSize: '12px', opacity: '0.75', lineHeight: '1.7' },
			code: { fontSize: '11px', opacity: '0.9' }
		};

		/**
		 * 把一条消息发进会话 —— 这是**页面 → agent** 的唯一通道。
		 *
		 * 为什么不走宿主半：宿主半没有「以用户身份提交一轮」的接口，而浏览器这边的
		 * **`sessions` 服务**就是官方聊天输入框用的那条路（`dsh-client-ui-conversation`
		 * 的 `send()` 最后落的也是 `binding.session.prompt(content, 'queue')`）。
		 * 会话身份由**本正文所属的那个会话**决定——每个会话绑定的工作台是一份独立正文，
		 * 所以求助只会发到它自己那个会话。
		 * 文本由项目页面自己定（刷题项目 现在用前缀 `【工作台·核对答案】`），
		 * 这一层只搬字符串、不解释它。
		 * @param sessionId - 本正文绑定的会话 id（空串 = 读不到，直接报错）。
		 * @param text - 要发的内容。
		 * @returns `{ ok, error? }`
		 */
		async function askAgent(sessionId, text) {
			// 服务名是 `sessions`（0.2.0-rc.2 实测；`sessionController` 这个客户端服务名不存在）
			const sessions = clientCtx?.get?.('sessions');
			if (sessions === undefined) {
				return { ok: false, error: `客户端拿不到 sessions 服务（探测：${controllerProbes()}）` };
			}
			// 会话已开着的走 binding；没 materialize 过就 retain 一份临时的，用完释放
			let reference;
			let binding = sessions.binding?.(sessionId);
			if (binding === undefined) {
				try {
					reference = sessions.retainAgentScope?.(sessionId);
					binding = reference?.binding;
				} catch (error) {
					return { ok: false, error: `拿不到会话 ${sessionId} 的作用域：${String(error?.message ?? error)}` };
				}
			}
			const session = binding?.session;
			if (session === undefined || typeof session.prompt !== 'function') {
				return { ok: false, error: `会话 ${sessionId} 上没有 prompt（binding.session 为空？）` };
			}
			try {
				// 官方签名：prompt(content, mode, signal, requestId)，content 是块数组
				const result = await session.prompt([{ type: 'text', text }], 'queue');
				if (result !== undefined && result.ok === false) {
					const error = result.error ?? {};
					return { ok: false, error: `prompt 被拒：${error.code ?? '?'} ${error.message ?? JSON.stringify(error)}` };
				}
				return { ok: true };
			} catch (error) {
				return { ok: false, error: String(error?.message ?? error) };
			} finally {
				try {
					reference?.release?.();
				} catch {
					// 释放失败无所谓：真正持有它的是会话自己的生命周期
				}
			}
		}

		/** 排错用：把几个可能的服务名各探一遍，别只说「拿不到」。 */
		function controllerProbes() {
			return ['sessions', 'sessionController', 'uiSession', 'connection']
				.map((name) => {
					try {
						return `${name}=${typeof clientCtx?.get?.(name)}`;
					} catch (error) {
						return `${name}=get抛错(${String(error?.message ?? error)})`;
					}
				})
				.join(' ');
		}

		/** ping 用：sessions 服务在不在、这个会话的 session.prompt 能不能拿到。 */
		function controllerState(sessionId) {
			try {
				const sessions = clientCtx?.get?.('sessions');
				const binding = sessions?.binding?.(sessionId);
				return {
					service: typeof sessions,
					controller: typeof binding?.session?.prompt
				};
			} catch (error) {
				return { service: `get抛错(${String(error?.message ?? error)})`, controller: '未知' };
			}
		}

		/** 正文：项目选择器 + 页签（清单里的 pages）+ iframe。 */
		function WorktableBody() {
			// 本正文属于哪个会话：挂载时它一定正被选中（keepMounted 只是让它切走后继续活着）
			const [session] = React.useState(() => readSessionId());
			const [projects, setProjects] = React.useState(null);
			// 初始项目：agent 刚指定的 → 本会话记住的 → 全客户端最近用过的（新会话不用重选）
			const [project, setProject] = React.useState(
				() => openRequest.get(session) ?? storedProject(session) ?? lastProject() ?? ''
			);
			/** 当前项目的页面清单（`worktable.json` 的 pages）；null = 还没读到。 */
			const [pages, setPages] = React.useState(null);
			/** 当前页签 id；空串 = 还没定（读到清单后落到第一页）。 */
			const [pageId, setPageId] = React.useState('');
			const [error, setError] = React.useState('');
			// 项目改名/删除后要说一句，别静默换到别的项目
			const [notice, setNotice] = React.useState('');
			// 默认不自动重载页面（用户可能正看着 agent 改），用 nonce 手动触发
			const [nonce, setNonce] = React.useState(0);
			// 页面里的求助按钮（提示 / 解析）经 postMessage 找上来，靠它认人（只认自己这个 iframe）
			const frameRef = React.useRef(null);
			/** 当前项目列表快照：页面发来的「打开某个项目」请求要用它校验目标是否存在。 */
			const projectsRef = React.useRef(null);
			/**
			 * 页签保活登记表：`{ project, pages: [{ id, entry, title, src }] }`。
			 * 访问过的页各挂一个 iframe，非当前页 `display:none` —— 切页签不再重建 iframe，
			 * 页面里的选择、日志、已取到的数据都还在。换项目时整表清空（那是另一个项目的页面）。
			 */
			const [mounted, setMounted] = React.useState({ project: '', pages: [] });
			/**
			 * 页面被要求带上的查询串：`{ project, map: { [pageId]: 'set=…&i=…' } }`。
			 * 没有它的话，下面那个 effect 每次都会把 src 重算成「干净地址」，navigate 刚设的查询串当场被覆盖
			 * ——现象就是「跳到核实页了，但页面上没有那条线索」。
			 */
			const [pageQuery, setPageQuery] = React.useState({ project: '', map: {} });

			const load = React.useCallback(() => {
				fetchProjects()
					.then((rows) => {
						setProjects(rows);
						setError('');
						setProject((current) => {
							const names = rows.map((row) => row.name);
							if (current === '') return names[0] ?? '';
							if (names.includes(current)) return current;
							// 记着的项目不在了（改名或删除）→ 换到第一个并说明；不改名的话不会走到这
							setNotice(`「${current}」不在项目列表里了（改名或删除？），已换到「${rows[0]?.title ?? ''}」。`);
							return names[0] ?? '';
						});
					})
					.catch((err) => {
						setProjects([]);
						setError(String(err));
					});
			}, []);

			// agent 推来的「打开」指令：换项目，并重读一次列表（项目可能刚改过名）
			React.useEffect(
				() =>
					subscribeOpen(session, (next) => {
						setNotice('');
						setProject(next);
						load();
					}),
				[load, session]
			);

			React.useEffect(() => {
				load();
			}, [load]);

			React.useEffect(() => {
				projectsRef.current = projects;
			}, [projects]);

			// 项目一变就读它的页面清单（页签）。读的是项目自己的 worktable.json：
			// 换项目、点「列表」都会重读；当前页签不在新清单里（改过 id/改名）就落回第一页。
			React.useEffect(() => {
				if (project === '') return undefined;
				let alive = true;
				setPages(null);
				fetchPages(project).then((list) => {
					if (!alive) return;
					setPages(list);
					setPageId((current) => (list.some((page) => page.id === current) ? current : list[0].id));
				});
				return () => {
					alive = false;
				};
			}, [project]);

			// 页面清单的 ref：消息回调在 effect 里，闭包会拿到首渲染的空清单，这里每次渲染刷新
			const pagesRef = React.useRef([]);
			pagesRef.current = pages ?? [];

			// 页签保活：把当前页登记进挂载表；换项目清空；清单里删掉的页一并摘掉
			React.useEffect(() => {
				if (project === '' || pageId === '' || pages === null) return;
				const page = pages.find((row) => row.id === pageId);
				if (page === undefined) return;
				const query = pageQuery.project === project ? (pageQuery.map[pageId] ?? '') : '';
				const src =
					`${MOUNT}/${encodeURIComponent(project)}/` +
					`${page.entry.split('/').map(encodeURIComponent).join('/')}?` +
					[query, `t=${String(nonce)}`].filter((part) => part !== '').join('&');
				setMounted((prev) => {
					const same = prev.project === project ? prev.pages : [];
					const hit = same.find((row) => row.id === pageId);
					const entry = { id: page.id, entry: page.entry, title: page.title, src };
					const next =
						hit === undefined
							? [...same, entry]
							: same.map((row) => (row.id === pageId ? entry : row));
					// 清单重读后消失的页不再挂着（避免留一个永远看不到的 iframe）
					return { project, pages: next.filter((row) => pages.some((q) => q.id === row.id)) };
				});
			}, [project, pageId, pages, nonce, pageQuery]);

			// 「列表」按钮既刷项目列表、也重读页面清单（清单是数据，改完不用重载客户端半）
			const reloadAll = React.useCallback(() => {
				load();
				if (project === '') return;
				fetchPages(project).then((list) => {
					setPages(list);
					setPageId((current) => (list.some((page) => page.id === current) ? current : list[0].id));
				});
			}, [load, project]);

			// 页面 → 会话的桥：页面只说「文本」，会话身份由这个 iframe 属于谁决定
			React.useEffect(() => {
				const onMessage = (event) => {
					const frame = frameRef.current;
					if (frame === null || event.source !== frame.contentWindow) return; // 不是本页发来的，不理
					const data = event.data;
					if (data === null || typeof data !== 'object') return;
					// 回执里永远带版本戳：页面靠它区分旧版客户端半
					const reply = (payload, type = 'worktable:ask-result') => {
						try {
							event.source.postMessage({ type, ...payload, build: CLIENT_BUILD }, '*');
						} catch {
							// 页面已经换掉了，回不去就算了
						}
					};
					// 页面请求切页（例如信息采集页点了一张线索卡片 → 去核实页）。
					// 页面不自己跳：它只报「哪个 entry + 什么查询串」，切页签与 iframe 的 src 都由宿主定，
					// 这样工具条上的高亮才跟内容一致（自己跳的话页签还停在旧页上）。
					if (data.type === 'worktable:navigate') {
						const path = typeof data.path === 'string' ? data.path.trim() : '';
						const query = typeof data.query === 'string' ? data.query.trim() : '';
						const page = pagesRef.current.find((row) => row.entry === path);
						if (page === undefined) {
							reply({ ok: false, error: `不是本项目的页面：${path || '(空)'}` }, 'worktable:navigate-result');
							return;
						}
						const base =
							`${MOUNT}/${encodeURIComponent(project)}/` +
							`${page.entry.split('/').map(encodeURIComponent).join('/')}`;
						const src = `${base}?${[query, `t=${String(nonce)}`].filter((part) => part !== '').join('&')}`;
						setMounted((prev) => {
							const same = prev.project === project ? prev.pages : [];
							const entry = { id: page.id, entry: page.entry, title: page.title, src };
							const hit = same.find((row) => row.id === page.id);
							const next = hit === undefined ? [...same, entry] : same.map((row) => (row.id === page.id ? entry : row));
							return { project, pages: next };
						});
						setPageQuery((prev) => ({
							project,
							map: { ...(prev.project === project ? prev.map : {}), [page.id]: query }
						}));
						setPageId(page.id);
						reply({ ok: true, page: page.id }, 'worktable:navigate-result');
						return;
					}

					// 页面请求切到另一个项目（项目目录页的卡片墙用它跳转）
					if (data.type === 'worktable:open-project') {
						const target = typeof data.project === 'string' ? data.project.trim() : '';
						const exists = (projectsRef.current ?? []).some((row) => row.name === target);
						if (!exists) {
							reply({ ok: false, error: `没有这个项目：${target || '(空)'}` }, 'worktable:open-project-result');
							return;
						}
						setNotice('');
						setProject(target);
						setPageId('');
						reply({ ok: true, project: target }, 'worktable:open-project-result');
						return;
					}

					// 自检：页面点按钮前先问「你还在吗、是不是新版」——不回话就说明嵌的是旧客户端半
					if (data.type === 'worktable:ping') {
						reply({ ok: true, session, ...controllerState(session) }, 'worktable:pong');
						return;
					}
					if (data.type !== 'worktable:ask') return;

					const text = typeof data.text === 'string' ? data.text.trim() : '';
					if (text === '') {
						reply({ ok: false, error: '求助内容是空的（页面发来的 text 是空白）' });
						return;
					}
					if (session === '') {
						reply({ ok: false, error: '这一页读不到会话 id（uiSession 没就绪？）' });
						return;
					}

					// 收尾只允许发生一次：prompt 挂住超过 ASK_TIMEOUT_MS 就先回一条超时，别让页面干等
					let settled = false;
					const settle = (payload) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						reply({ ...payload, session });
					};
					const timer = setTimeout(
						() => settle({ ok: false, error: `session.prompt 超过 ${ASK_TIMEOUT_MS / 1000} 秒没返回（会话在忙？）` }),
						ASK_TIMEOUT_MS
					);
					// .catch 不能省：askAgent 自己抛错（比如服务读取抛）时，没有它就没有任何回执
					askAgent(session, text)
						.catch((error) => ({ ok: false, error: `桥内部抛错：${String(error?.message ?? error)}` }))
						.then(settle);
				};
				window.addEventListener('message', onMessage);
				return () => window.removeEventListener('message', onMessage);
				// project / nonce 也要进依赖：切页请求要用当前项目与前缀，闭包拿到旧值会拼错地址
			}, [session, project, nonce]);

			React.useEffect(() => {
				rememberProject(session, project);
				// 告诉指令流「这个会话的工作台在看这个项目」，它会把 ?project= 带上去（变了才重连）
				projectBySession.set(session, project);
				reportPresence(session);
			}, [session, project]);

			if (projects === null) {
				return h('div', { style: S.note }, '正在读取项目列表…');
			}

			if (error !== '') {
				return h('div', { style: S.note }, `读不到项目列表：${error}`);
			}

			if (projects.length === 0) {
				return h(
					'div',
					{ style: S.note },
					h('div', null, '还没有任何项目带工作台。'),
					h('div', { style: { marginTop: '10px' } }, '在项目目录里建一个工作台：'),
					h(
						'pre',
						{ style: S.code },
						'<项目>/.worktable/\n├── index.html\n└── worktable.json'
					),
					h('div', { style: { marginTop: '10px', opacity: '0.8' } }, '或让 agent 帮你建一个。')
				);
			}

			const pageList = pages ?? [];
			/** 当前页签（清单还没读到时先按 index.html 起，读完会立刻校正）。 */
			const active = pageList.find((page) => page.id === pageId) ?? pageList[0] ?? { id: 'home', title: '首页', entry: 'index.html' };
			const src = `${MOUNT}/${encodeURIComponent(project)}/${active.entry.split('/').map(encodeURIComponent).join('/')}?t=${String(nonce)}`;

			return h(
				'div',
				{ style: S.root },
				h(
					'div',
					{ className: 'dsh-worktable-bar' },
					h(
						'select',
						{
							value: project,
							onChange: (event) => {
								setNotice('');
								setProject(event.target.value);
							},
							'aria-label': '选择项目'
						},
						projects.map((row) => h('option', { key: row.name, value: row.name }, row.title))
					),
					h(
						'button',
						{
							type: 'button',
							title: '刷新项目列表与页面清单',
							onClick: () => {
								reloadAll();
							}
						},
						'刷新列表'
					),
					h(
						'button',
						{
							type: 'button',
							title: '重新加载页面（不自动刷新，以免打断你正在做的事）',
							onClick: () => {
								setNonce((n) => n + 1);
							}
						},
						'刷新页面'
					)
				),
				// 页签：只在清单里声明了多页时画（单页项目保持原样，不多一条装饰）
				pageList.length > 1
					? h(
							'div',
							{ className: 'dsh-worktable-tabs', role: 'tablist' },
							pageList.map((page) =>
								h(
									'button',
									{
										key: page.id,
										type: 'button',
										role: 'tab',
										className: page.id === active.id ? 'dsh-worktable-tab is-active' : 'dsh-worktable-tab',
										'aria-selected': page.id === active.id,
										title: page.entry,
										onClick: () => {
											// 手点页签 = 想看这一页的常态（例如「核实」的最新记录），把带参数的地址清掉
											setPageQuery({ project, map: {} });
											setPageId(page.id);
										}
									},
									page.title
								)
							)
						)
					: null,
				notice === '' ? null : h('div', { className: 'dsh-worktable-notice' }, notice),
				// 每个访问过的页各一个 iframe；只有当前页显示，其余 display:none 保活。
				// 刻意不加 sandbox：同源 iframe 才能复用官方鉴权（不透明源会被围栏 403）。
				// 项目页面因此持有操作员权限，这是明确接受的契约，见 docs/design.md。
				(mounted.project === project && mounted.pages.length > 0
					? mounted.pages
					: [{ id: active.id, entry: active.entry, title: active.title, src }]
				).map((page) =>
					h('iframe', {
						key: `${project}\n${page.entry}`,
						ref: page.id === active.id ? frameRef : undefined,
						className: 'dsh-worktable-frame',
						style: page.id === active.id ? S.frame : { ...S.frame, display: 'none' },
						src: page.src,
						title: `工作台：${project} / ${page.title}`
					})
				)
			);
		}

		/**
		 * @param ctx - 客户端根上下文，带座位注册表与服务面。
		 */
		function apply(ctx) {
			// 模块作用域的清理逻辑要用它读客户端服务（下面的 prune / readSessionId 都靠这一份）
			clientCtx = ctx;
			// 「把右列切到工作台」这件事只有这里能做，指令处理函数借它用
			focusWorktable = () => {
				ctx.sidebarRight.openTab(TAB_KIND);
			};

			// 样式表：进 head，卸载时随 effect 一起摘掉
			ctx.effect(() => {
				const style = document.createElement('style');
				style.dataset.plugin = 'dsh-worktable';
				style.textContent = STYLE;
				document.head.appendChild(style);
				return () => {
					style.remove();
				};
			}, 'dsh-worktable: styles');

			// 1) 类型是什么
			ctx.effect(
				() =>
					ctx.sidebarRightTabs.register({
						id: TAB_ID,
						kind: TAB_KIND,
						title: () => '工作台',
						// 切走会话也把这个正文留在后台挂着（官方右栏的「保留挂载」）：
						// 不带它，切走会话时这份视图会被 retire → React 卸载 → iframe 销毁，
						// 切回来等于整页重载（页面内存里的轮询/输出全丢；宿主半的任务其实还在跑）。
						// 代价：每个开过工作台的会话各留一个活着的 iframe（它在后台仍会轮询）。
						keepMounted: true,
						guide: [
							{
								id: 'worktable',
								order: 50,
								title: () => '工作台',
								description: () => '当前项目的工作台页面'
							}
						]
					}),
				'dsh-worktable: tab type'
			);

			// 会话归档 / 删除时，把它的项目键一起收掉（不清理的话 localStorage 只增不减）
			ctx.effect(() => {
				const disposers = [
					ctx.get('sessions')?.list?.subscribe?.(() => pruneStoredProjects()),
					ctx.get('workspaces')?.list?.subscribe?.(() => pruneStoredProjects())
				];
				pruneStoredProjects();
				return () => {
					for (const dispose of disposers) {
						if (typeof dispose === 'function') dispose();
					}
				};
			}, 'dsh-worktable: prune stale project keys');

			// 2) 正文
			ctx.effect(
				() =>
					ctx.slots.inject('sidebar.right.pane.tab', () =>
						ctx.slots.register(
							{
								name: 'sidebar.right.pane.tab',
								key: TAB_ID
							},
							WorktableBody
						)
					),
				'dsh-worktable: tab body'
			);

			// 3) 指令流：agent 说「打开 X 的工作台」→ 宿主半推下来 → 这里真的切过去
			//
			// 定向：宿主半要把指令只推给「正在看发起那个会话」的页面，所以页面得先报出
			// 自己在看哪个会话。来源是 uiSession.current（主视图绑定的会话，官方
			// publishMain() 用同一份数据，`this.current.value.key` 就是会话 id）。
			// 会话一变必须重连，否则宿主半还按旧会话找我们。EventSource 没法改 URL，只能重建。
			let stream;
			// 「现在在看哪个会话」：指令流按它重连，正文按它认自己是哪个会话（见上面 readSessionId）
			const readSession = () => {
				try {
					const binding = ctx.get('uiSession')?.current?.getSnapshot?.();
					return typeof binding?.key === 'string' ? binding.key : '';
				} catch {
					return '';
				}
			};
			readSessionId = readSession;
			clientCtx = ctx;
			ctx.effect(() => {
				const ui = ctx.get('uiSession');
				const source = ui?.current;

				let reported = null;

				const connect = (session) => {
					// 会话或项目任一变了都得重连：EventSource 改不了 URL
					const project = session === '' ? '' : (projectBySession.get(session) ?? '');
					const signature = `${session}\n${project}`;
					if (signature === reported) return;
					reported = signature;
					stream?.close();
					const params = new URLSearchParams();
					if (session !== '') params.set('session', session);
					if (project !== '') params.set('project', project);
					const query = params.size === 0 ? '' : `?${params.toString()}`;
					stream = new EventSource(`${MOUNT}/events${query}`);
					stream.onmessage = (event) => {
						let command;
						try {
							command = JSON.parse(String(event.data));
						} catch {
							return; // 认不出的负载就当没有
						}
						if (command?.type !== 'open') return;
						// 双保险：宿主半已按会话筛过，这里再核一次（读不到自己的会话就不拦）
						const mine = readSession();
						if (typeof command.session === 'string' && command.session !== '' && mine !== '' && command.session !== mine) return;
						handleOpenCommand(command);
					};
					// onerror 不用管：EventSource 自己会重连（页面刷新/宿主半热重载都能自愈）
				};

				reportPresence = (session) => {
					if (session === readSession()) connect(session);
				};
				connect(readSession());
				const unsubscribe = source?.subscribe?.(() => {
					connect(readSession());
				});

				return () => {
					unsubscribe?.();
					stream?.close();
					stream = undefined;
					reportPresence = () => {};
				};
			}, 'dsh-worktable: open commands');

			// 调试钩子（验证用；也方便以后从控制台开页）
			window.__dshWorktable = {
				build: CLIENT_BUILD,
				open: () => ctx.sidebarRight.openTab(TAB_KIND),
				list: fetchProjects,
				handle: handleOpenCommand,
				requested: (session) => openRequest.get(session ?? readSessionId()),
				stored: (session) => storedProject(session ?? readSessionId()),
				last: lastProject,
				prune: pruneStoredProjects,
				archived: (limit = 5) =>
					(ctx.get('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds ?? []).slice(0, limit),
				stream: () => stream,
				session: readSession
			};

			console.log('dsh-worktable 已加载（右列「工作台」）');
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
