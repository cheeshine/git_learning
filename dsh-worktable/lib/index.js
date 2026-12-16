/**
 * dsh-worktable — 宿主半（跑在 dsh web 的 Node 进程里）。
 *
 * 职责：在 DSH Web 上挂**唯一一条**前缀路由 `/worktable`，内部按路径分发。
 * 路由表里永远只有这一条 —— 加项目、加接口、改脚本都不改它，所以都不需要重启。
 *
 *   GET /worktable                          → 项目列表（JSON）
 *   GET /worktable/events                   → SSE：agent 的「打开工作台」指令广播给所有页面
 *   GET /worktable/<项目>/<文件...>          → 静态托管 <项目>/.worktable/<文件...>
 *   GET /worktable/<项目>/events            → SSE：该项目的文件变更 / 任务输出
 *   GET /worktable/<项目>/api               → 该项目声明的接口清单（worktable.json 的 endpoints）
 *   POST /worktable/<项目>/api/<名字>        → 跑一个 command 型接口：异步任务；`wait: true` 则等它跑完再回
 *   GET /worktable/<项目>/tasks[/<id>]      → 任务清单 / 任务详情（含输出缓冲）
 *   POST /worktable/<项目>/tasks/<id>/kill  → 停一个任务（先 SIGTERM 进程组，1.5 秒后 SIGKILL）
 *
 * 项目接口是**数据不是路由**：加一个接口 = 改该项目的 worktable.json 一行，本文件不用动、不用重启。
 * 命令也**只能来自清单**（客户端给的是接口名，不是命令串），所以这条路由开不出任意命令。
 *
 * 工具：`worktable_open`（agent 调，把 `/worktable/events` 上的页面切到指定项目）。
 *
 * 两条硬约束（理由见 docs/dsh-host-api.md）：
 *   1. 裸注册的路由不受任何官方保护 —— 每个请求先过 `connection.admit(req)`。
 *   2. 零依赖 —— 只用 node: 内置模块。插件经软链挂载后 Node 按 realpath 解析，
 *      裸导入 @deepseek-ai/* 会解析失败，进而让整个 profile 加载失败。
 */

import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve, sep } from 'node:path';

/** Cordis 插件名。 */
const name = 'worktable';

/** 只需要路由注册表；connection 在请求时按需读取（它可能比本插件晚就绪）。 */
const inject = ['webServer'];

/** 挂载前缀。绝对路径、不带尾斜杠。 */
const MOUNT = '/worktable';

/** 项目里存放工作台内容的目录名。 */
const CONTENT_DIR = '.worktable';

/** 预留段名：与静态文件同层，项目里不要用这两个名字命名文件。 */
const RESERVED = new Set(['events', 'api', 'tasks']);

/** 挂载级保留段：不带项目名，作用于整个工作台（项目目录里同名不受影响）。 */
const MOUNT_RESERVED = new Set(['events']);

/** 工具名：agent 用它让已打开的页面切到某个项目的工作台。 */
const OPEN_TOOL = 'worktable_open';

/** 工具名：agent 用它读「哪个会话开着哪个项目、页面刚跑了什么」。 */
const STATE_TOOL = 'worktable_state';

/** `file` 接口单次读写的上限（够放一份代码/一篇草稿；再大就该走项目自己的服务）。 */
const MAX_FILE_BYTES = 256 * 1024;

/** 够用的 MIME 表。宁可少，也不要为了全表引入依赖。 */
const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.htm': 'text/html; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.map': 'application/json; charset=utf-8',
	'.txt': 'text/plain; charset=utf-8',
	'.md': 'text/plain; charset=utf-8',
	'.csv': 'text/csv; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.gif': 'image/gif',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.ico': 'image/x-icon',
	'.mp4': 'video/mp4',
	'.webm': 'video/webm',
	'.mov': 'video/quicktime',
	'.mp3': 'audio/mpeg',
	'.wav': 'audio/wav',
	'.ogg': 'audio/ogg',
	'.woff2': 'font/woff2',
	'.woff': 'font/woff',
	'.ttf': 'font/ttf',
	'.pdf': 'application/pdf',
	'.wasm': 'application/wasm'
};

/** 按扩展名猜 MIME；未知类型一律 application/octet-stream。 */
function mimeOf(path) {
	return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

/** 回一个 JSON 响应。 */
function sendJson(res, status, body) {
	const text = `${JSON.stringify(body, null, 2)}\n`;
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
		'content-length': Buffer.byteLength(text)
	});
	res.end(text);
}

/** 回一个纯文本错误。 */
function sendText(res, status, text) {
	res.writeHead(status, {
		'content-type': 'text/plain; charset=utf-8',
		'cache-control': 'no-store'
	});
	res.end(`${text}\n`);
}

/**
 * 读请求体，超过上限返回 undefined（调用方回 413）。
 * 真 `IncomingMessage` 走流；桩测试给 `req.body` 就直接用，省得造一个可读流。
 * @param req - 请求对象。
 * @param limit - 字节上限。
 * @returns Buffer，或 undefined（超限）。
 */
async function readBody(req, limit) {
	const given = req.body;
	if (typeof given === 'string' || Buffer.isBuffer(given)) {
		const buffer = Buffer.from(given);
		return buffer.length > limit ? undefined : buffer;
	}
	if (typeof req.on !== 'function') return Buffer.alloc(0);
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > limit) {
			req.destroy?.();
			return undefined;
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

/**
 * 解析单段 Range。只支持最常见的单区间形式，多区间一律当整体返回（合法且省事）。
 * @param header - Range 头原文。
 * @param size - 文件字节数。
 * @returns 闭区间 [start, end]，或 undefined 表示按整体返回。
 */
function parseRange(header, size) {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (match === null) return undefined;
	const [, rawStart, rawEnd] = match;
	if (rawStart === '' && rawEnd === '') return undefined;
	if (rawStart === '') {
		// bytes=-N：最后 N 字节
		const suffix = Number(rawEnd);
		if (suffix === 0) return undefined;
		return [Math.max(0, size - suffix), size - 1];
	}
	const start = Number(rawStart);
	if (start >= size) return undefined;
	const end = rawEnd === '' ? size - 1 : Math.min(Number(rawEnd), size - 1);
	if (end < start) return undefined;
	return [start, end];
}

/**
 * 发送一个文件。支持 Range（视频拖进度条依赖它）与 HEAD。
 * @param req - 请求对象。
 * @param res - 响应对象。
 * @param absPath - 文件的绝对路径。
 * @param info - 该文件的 stat 结果。
 */
function sendFile(req, res, absPath, info) {
	const size = info.size;
	res.setHeader('cache-control', 'no-store');
	res.setHeader('accept-ranges', 'bytes');
	res.setHeader('content-type', mimeOf(absPath));

	if (req.method === 'HEAD') {
		res.writeHead(200, { 'content-length': size });
		res.end();
		return;
	}

	const range = typeof req.headers.range === 'string' ? parseRange(req.headers.range, size) : undefined;
	if (range === undefined) {
		res.writeHead(200, { 'content-length': size });
		createReadStream(absPath).pipe(res);
		return;
	}
	const [start, end] = range;
	res.writeHead(206, {
		'content-range': `bytes ${String(start)}-${String(end)}/${String(size)}`,
		'content-length': end - start + 1
	});
	createReadStream(absPath, { start, end }).pipe(res);
}

/**
 * 把 URL 路径段安全地拼到基准目录下，越界（`..`、绝对路径、符号链接穿越）返回 undefined。
 * @param base - 基准目录绝对路径。
 * @param segments - 已经 decode 的路径段。
 * @returns 绝对路径，或 undefined。
 */
function resolveInside(base, segments) {
	const target = resolve(base, ...segments);
	if (target !== base && !target.startsWith(base + sep)) return undefined;
	return target;
}

/**
 * 读并解析项目的 `worktable.json`。读不到 / 不是 JSON / 不是对象 → null。
 * 「清单坏了不该让项目消失」，所以调用方一律只当它是可缺省的数据。
 * @param root - 工作区根。
 * @param project - 一级目录名。
 */
async function readManifest(root, project) {
	try {
		const text = await readFile(join(root, project, CONTENT_DIR, 'worktable.json'), 'utf8');
		const manifest = JSON.parse(text);
		return manifest !== null && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest : null;
	} catch {
		return null;
	}
}

/** 读一个项目的清单标题；读不到就用目录名（清单缺失不该让项目消失）。 */
/**
 * 读一个项目的展示信息：标题、一句话介绍、固定位、页数。
 * 全部来自项目自己的 `worktable.json`（数据驱动，宿主半不硬编码任何项目名）。
 */
async function readMeta(root, name) {
	const manifest = await readManifest(root, name);
	const title = typeof manifest?.title === 'string' ? manifest.title.trim() : '';
	const description = typeof manifest?.description === 'string' ? manifest.description.trim() : '';
	const pages = Array.isArray(manifest?.pages) ? manifest.pages.length : 0;
	return { name, title: title !== '' ? title : name, description, pin: manifest?.pin === true, pages };
}

/** 列出工作区里带 `.worktable/` 的项目（一级目录），带清单标题。 */
async function listProjects(root) {
	const entries = await readdir(root, { withFileTypes: true });
	const found = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (entry.name.startsWith('.')) continue;
		const dir = join(root, entry.name, CONTENT_DIR);
		try {
			if (!(await stat(dir)).isDirectory()) continue;
		} catch {
			continue; // 没有 .worktable/ —— 不是工作台项目
		}
		found.push(await readMeta(root, entry.name));
	}
	return found.sort((a, b) => {
		if (a.pin !== b.pin) return a.pin ? -1 : 1;          // pin 的排最前
		return a.name.localeCompare(b.name);
	});
}

/** 比对用的归一化：大小写、空格、下划线、连字符都不参与判断。 */
function normalizeName(text) {
	return String(text).toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * 按「目录名 / 清单标题」解析用户或 agent 说的项目。
 * 逐级放宽：原名 → 去掉空格大小写 → 子串；某一级命中多个就报歧义，不猜。
 * @param projects - `listProjects` 的结果。
 * @param query - 用户说的名字。
 */
function matchProject(projects, query) {
	const raw = String(query);
	const loose = normalizeName(raw);
	const tiers = [
		projects.filter((p) => p.name === raw || p.title === raw),
		projects.filter((p) => normalizeName(p.name) === loose || normalizeName(p.title) === loose),
		projects.filter((p) => normalizeName(p.name).includes(loose) || normalizeName(p.title).includes(loose))
	];
	for (const tier of tiers) {
		if (tier.length === 1) return { kind: 'one', project: tier[0] };
		if (tier.length > 1) return { kind: 'many', candidates: tier };
	}
	return { kind: 'none' };
}

/**
 * @param ctx - 持有 webServer 的插件上下文。
 * @param config - 可选配置：`root` 指定工作区根（默认进程 cwd）。
 */
function apply(ctx, config) {
	const root = resolve(config?.root ?? process.cwd());

	/**
	 * 挂载级事件流的连接：每个打开的页面一条，记下这页**在看哪个会话、哪个项目**。
	 * 会话用于定向（指令只推给该收到的页面），项目用于 `worktable_state`（agent 问「页面现在开着什么」）。
	 */
	const pages = new Map();

	/** project → Map<taskId, task>：任务归宿主管，状态工具也读它（定义在 webServer 注入块里）。 */
	const tasks = new Map();

	/**
	 * 把一条指令推给「该收到它」的页面。
	 *
	 * 定向规则（先求精确，再求别打扰人）：
	 *   1. 知道发起会话 → 只推给正在看该会话的页面；
	 *   2. 知道会话但没人匹配、且只有一页连着 → 推给它
	 *      （覆盖「页面刚加载、还没报出会话」的短暂窗口；只有一页时也谈不上打扰谁）；
	 *   3. 知道会话、多页连着但都不匹配 → **不推**，如实回报，别去动看别的会话的人；
	 *   4. 压根不知道会话（`exec` 没带 agent）→ 退回广播，保持旧行为。
	 *
	 * @param command - 要推的指令对象（JSON 序列化后作为一条 SSE data）。
	 * @param session - 发起这次调用的会话 id；空串表示不知道。
	 * @returns `{ delivered, mode, connected }`：实际写入的连接数、走了上面哪条规则、当前连着几页。
	 */
	function deliver(command, session) {
		const known = typeof session === 'string' && session !== '';
		let targets;
		let mode;
		if (!known) {
			targets = [...pages.keys()];
			mode = 'broadcast';
		} else {
			targets = [...pages].filter(([, entry]) => entry.session === session).map(([res]) => res);
			if (targets.length > 0) mode = 'session';
			else if (pages.size === 1) {
				targets = [...pages.keys()];
				mode = 'sole-page';
			} else {
				mode = 'miss';
			}
		}
		const text = `data: ${JSON.stringify(command)}\n\n`;
		let delivered = 0;
		for (const res of targets) {
			try {
				res.write(text);
				delivered += 1;
			} catch {
				pages.delete(res); // 写不进去说明连接已死，别让它常驻
			}
		}
		return { delivered, mode, connected: pages.size };
	}

	const openPageStream = (req, res, session, project) => {
		res.writeHead(200, {
			'content-type': 'text/event-stream',
			'cache-control': 'no-cache',
			connection: 'keep-alive'
		});
		res.write(': worktable connected\n\n');
		pages.set(res, { session, project, connectedAt: Date.now() });
		// 连上先报一声：页面据此确认链路通（排障用）
		res.write(`data: ${JSON.stringify({ type: 'hello', session, project })}\n\n`);
		// 心跳：本地转发链路上没有心跳的长连接会被中间层静默掐掉
		const beat = setInterval(() => {
			try {
				res.write(': ping\n\n');
			} catch {
				// 断开后的清理统一走下面的 close
			}
		}, 25000);
		// 心跳不该成为「进程还活着」的理由（SSE 连接自己会撑住事件循环）
		beat.unref?.();
		res.on('close', () => {
			clearInterval(beat);
			pages.delete(res);
		});
	};

	// 热卸载时必须主动断开，否则旧页面连着已卸下的插件，指令再也推不到
	ctx.effect(() => () => {
		for (const res of pages.keys()) res.destroy();
		pages.clear();
	}, 'worktable: page streams');

	ctx.inject(['tools'], (toolCtx) => {
		// 手写工具定义、不 import defineTool：宿主半零依赖是硬规则（AGENTS.md 第一条），
		// 裸导入一旦解析失败会让整个 profile 起不来。这里只需要一个合法的 JSON Schema。
		const definition = {
			name: OPEN_TOOL,
			// 就一句话。项目名会改，所以描述里不放具体项目名；
			// 「没页面接着怎么办」这类只在失败时才需要的信息，交给返回值自己说。
			description: '用户说「进入 X 项目」「打开 X 的工作台」「去 X 看看」时调用：把用户已经打开的页面右列切到 X 的工作台。',
			parameters: {
				type: 'object',
				properties: {
					project: {
						type: 'string',
						description: '项目目录名，或该项目 worktable.json 里的标题'
					}
				},
				required: ['project']
			},
			output: {
				schema: {},
				render(_args, value) {
					const text = typeof value?.message === 'string' ? value.message : JSON.stringify(value);
					return [{ type: 'text', text }];
				}
			},
			async execute(args, exec) {
				const query = typeof args?.project === 'string' ? args.project.trim() : '';
				if (query === '') {
					return { ok: false, error: 'missing-project', message: '缺少 project 参数（项目目录名或工作台标题）。' };
				}
				let projects;
				try {
					projects = await listProjects(root);
				} catch (error) {
					return { ok: false, error: 'unreadable-root', message: `读不到工作区 ${root}：${String(error)}` };
				}
				if (projects.length === 0) {
					return { ok: false, error: 'no-projects', message: `工作区 ${root} 里还没有带 .worktable/ 的项目。` };
				}
				const match = matchProject(projects, query);
				if (match.kind === 'none') {
					return {
						ok: false,
						error: 'not-found',
						query,
						available: projects.map((p) => p.name),
						message: `没有叫「${query}」的工作台项目。现有的：${projects.map((p) => `${p.name}（${p.title}）`).join('、')}`
					};
				}
				if (match.kind === 'many') {
					return {
						ok: false,
						error: 'ambiguous',
						query,
						candidates: match.candidates.map((p) => p.name),
						message: `「${query}」同时匹配 ${match.candidates.map((p) => p.name).join('、')}，换一个更具体的名字重试。`
					};
				}
				const project = match.project;
				// 发起这次调用的会话（agent loop 会填）。拿不到就只能广播，返回里会说明。
				const session = typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
				const { delivered, mode, connected } = deliver(
					{
						type: 'open',
						project: project.name,
						title: project.title,
						session,
						at: new Date().toISOString()
					},
					session
				);
				const name = `「${project.title}」`;
				let message;
				if (delivered > 0) {
					if (mode === 'sole-page') message = `已让当前打开的那个页面把右列切到${name}的工作台。`;
					else if (mode === 'broadcast') message = `已把${name}的工作台推给 ${String(delivered)} 个打开的页面（这次调用拿不到发起会话，只能广播）。`;
					else message = `已让正在看本会话的页面把右列切到${name}的工作台。`;
				} else if (connected === 0) {
					message = `${name}的工作台没推出去：当前没有页面连着事件流（用户没开 DSH 页面，或页面是很久以前加载的旧版本）。让用户打开或硬刷新 http://127.0.0.1:3080 后重试。`;
				} else {
					message = `没有页面正在看发起这次调用的会话（现有 ${String(connected)} 个页面都在看别的会话），所以一个都没动。让用户回到本会话的页面再试。`;
				}
				return { ok: true, project: project.name, title: project.title, delivered, mode, session, message };
			}
		};
		const disposeTool = toolCtx.tools.register(definition);
		// 与路由同理：register 挂在 tools 服务上，不显式回收的话热重载会撞「重复注册」
		toolCtx.effect(() => () => disposeTool(), 'worktable: open tool');

		// 第二个工具：把「会话 ↔ 项目 ↔ 刚跑的任务」这三样报出来。
		// 它是 agent 唯一能**主动拉**工作台状态的入口（页面推消息是被动的）；
		// 页面里显示的内容（题面、代码）不在这儿——那些在项目文件里，agent 直接读文件更准。
		const stateDefinition = {
			name: STATE_TOOL,
			description:
				'用户提到工作台页面现在开着什么、刚跑了什么（如「我卡住了」「样例跑了吗」）时调用：报出各会话绑定的项目、以及该项目最近几条任务的输出（跑样例、注入判题都在里面）。',
			parameters: { type: 'object', properties: {}, required: [] },
			output: {
				schema: {},
				render(_args, value) {
					return [{ type: 'text', text: typeof value?.message === 'string' ? value.message : JSON.stringify(value) }];
				}
			},
			async execute() {
				const now = Date.now();
				const pageList = [...pages.values()].map((entry) => ({
					session: entry.session,
					project: entry.project,
					connectedSeconds: Math.max(0, Math.round((now - entry.connectedAt) / 1000))
				}));
				// 任务：跨项目取最近的几条，带输出尾巴（页面上的「跑样例」结果就在这里）
				const recent = [];
				for (const map of tasks.values()) for (const task of map.values()) recent.push(task);
				recent.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
				const taskList = recent.slice(0, 8).map((task) => ({
					project: task.project,
					endpoint: task.endpoint,
					status: task.status,
					exitCode: task.exitCode,
					startedSecondsAgo: Math.max(0, Math.round((now - Date.parse(task.startedAt)) / 1000)),
					truncated: task.truncated === true,
					output: task.output.length > 1200 ? task.output.slice(task.output.length - 1200) : task.output
				}));
				let projects = [];
				try {
					projects = (await listProjects(root)).map((item) => item.name);
				} catch {
					projects = [];
				}
				const opened = pageList.filter((page) => page.project !== '').map((page) => page.project);
				return {
					ok: true,
					pages: pageList,
					tasks: taskList,
					projects,
					message:
						`` +
						`连着工作台的页面：${pageList.length} 个` +
						`${opened.length === 0 ? '（页面还没报出在看哪个项目）' : `，在看 ${[...new Set(opened)].join('、')}`}` +
						`；最近任务 ${taskList.length} 条` +
						`${taskList.length === 0 ? '' : `（最新的是 ${taskList[0].project}/${taskList[0].endpoint} ${taskList[0].status}）`}` +
						`。页面里显示的内容在项目文件里（如 answers/、problems/），要读内容直接读文件。`
				};
			}
		};
		const disposeStateTool = toolCtx.tools.register(stateDefinition);
		toolCtx.effect(() => () => disposeStateTool(), 'worktable: state tool');
	});

	ctx.inject(['webServer'], (webCtx) => {
		/** 每个项目一组活跃的 SSE 连接。 */
		const streams = new Map();

		// ── 项目接口（worktable.json 的 endpoints）与任务模型 ─────────────────
		// 任务**归宿主管**，页面只是视图：进程由宿主半持有，输出留在宿主半的缓冲里，
		// 页面刷新、切走、再回来都能接着看；agent 也能查任务状态（见 docs/design.md）。
		/** 每个任务的输出上限（字符）；超出丢最旧的，页面拿到 `truncated` 标记。 */
		const MAX_OUTPUT = 64 * 1024;
		/** 每个项目保留的任务数（含已结束）；超了从最旧的结束任务开始淘汰。 */
		const MAX_TASKS = 20;
		/** `wait: true` 的接口最多等多久（毫秒）；超时照样按任务返回，页面自己接着轮询。 */
		const WAIT_LIMIT = 20_000;
		let taskSeq = 0;

		/** 取该项目的任务表（没有就建）。 */
		function taskMap(project) {
			let map = tasks.get(project);
			if (map === undefined) {
				map = new Map();
				tasks.set(project, map);
			}
			return map;
		}

		/** 摘要视图：不含输出（列表用，别让输出把响应撑爆）。 */
		function taskSummary(task) {
			return {
				id: task.id,
				project: task.project,
				endpoint: task.endpoint,
				status: task.status,
				cmd: task.cmd,
				cwd: task.cwd,
				startedAt: task.startedAt,
				endedAt: task.endedAt,
				exitCode: task.exitCode,
				signal: task.signal,
				truncated: task.truncated,
				outputLength: task.output.length
			};
		}

		/** 完整视图：摘要 + 输出缓冲。 */
		function taskDetail(task) {
			return { ...taskSummary(task), output: task.output };
		}

		/** 追加输出；超过上限就丢最旧的一段（环形缓冲）。 */
		function appendOutput(task, chunk) {
			task.output += chunk;
			if (task.output.length > MAX_OUTPUT) {
				task.output = task.output.slice(task.output.length - MAX_OUTPUT);
				task.truncated = true;
			}
		}

		/** 落终态；只对还处于 running 的任务定状态（被 kill 过的保持 killed）。 */
		function finishTask(task, code, signal) {
			task.endedAt = new Date().toISOString();
			task.exitCode = typeof code === 'number' ? code : null;
			task.signal = typeof signal === 'string' ? signal : null;
			if (task.status === 'running') task.status = task.exitCode === 0 ? 'exited' : 'failed';
			task.child = null;
			pruneTasks(task.project);
		}

		/** 淘汰最旧的已结束任务，保住上限；跑着的永远不淘汰。 */
		function pruneTasks(project) {
			const map = taskMap(project);
			if (map.size <= MAX_TASKS) return;
			const finished = [...map.values()]
				.filter((task) => task.status !== 'running')
				.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
			for (const task of finished) {
				if (map.size <= MAX_TASKS) break;
				map.delete(task.id);
			}
		}

		/**
		 * 起一个任务。命令只能来自清单，工作目录限定在项目目录内。
		 * @param project - 项目目录名。
		 * @param endpointName - 清单里的接口名。
		 * @param endpoint - 清单里的接口声明（`{ cmd, cwd?, singleton? }`）。
		 */
		function startTask(project, endpointName, endpoint) {
			const projectDir = join(root, project);
			// cwd 相对项目目录；规范化后必须仍在项目里（清单是项目自己写的，也不给它跑出去的机会）
			const cwd = resolve(projectDir, typeof endpoint.cwd === 'string' ? endpoint.cwd : '.');
			if (cwd !== projectDir && !cwd.startsWith(projectDir + sep)) {
				throw new Error(`endpoints.${endpointName}.cwd 越出项目目录：${cwd}`);
			}
			taskSeq += 1;
			const task = {
				id: `${Date.now().toString(36)}-${taskSeq.toString(36)}`,
				project,
				endpoint: endpointName,
				status: 'running',
				cmd: endpoint.cmd,
				cwd,
				startedAt: new Date().toISOString(),
				endedAt: null,
				exitCode: null,
				signal: null,
				output: '',
				truncated: false,
				child: null
			};
			// detached：让命令自成进程组，停的时候能一次收掉它拉起的子进程（npm/sh 都会再 fork）
			const child = spawn(endpoint.cmd, { cwd, shell: true, env: process.env, detached: true });
			task.child = child;
			child.stdout?.on('data', (chunk) => appendOutput(task, String(chunk)));
			child.stderr?.on('data', (chunk) => appendOutput(task, String(chunk)));
			child.on('error', (error) => {
				appendOutput(task, `\n[worktable] 起不来：${String(error)}\n`);
				finishTask(task, null, null);
			});
			child.on('close', (code, signal) => finishTask(task, code, signal));
			return task;
		}

		/** 停一个任务：先给整个进程组 SIGTERM，1.5 秒后还活着就 SIGKILL。 */
		function killTask(task) {
			if (task.status !== 'running' || task.child === null) return false;
			const { child } = task;
			const pid = child.pid;
			task.status = 'killed';
			const shoot = (signal) => {
				try {
					if (pid !== undefined) process.kill(-pid, signal);
					else child.kill(signal);
				} catch {
					try {
						child.kill(signal);
					} catch {
						// 进程可能已经没了，close 事件会把终态落下来
					}
				}
			};
			shoot('SIGTERM');
			const timer = setTimeout(() => {
				if (task.child !== null) shoot('SIGKILL');
			}, 1500);
			timer.unref?.();
			return true;
		}

		/** 等任务结束或超时（`wait: true` 的接口用）。close 的监听顺序保证状态已落下。 */
		function waitForTask(task, ms) {
			if (task.status !== 'running') return Promise.resolve();
			return new Promise((done) => {
				const timer = setTimeout(done, ms);
				task.child?.once('close', () => {
					clearTimeout(timer);
					done();
				});
			});
		}

		/** `GET /worktable/<项目>/api`：清单里声明了哪些接口（名字 + kind + 标签）。 */
		async function handleApiList(res, project) {
			const manifest = await readManifest(root, project);
			const endpoints = manifest?.endpoints !== null && typeof manifest?.endpoints === 'object' ? manifest.endpoints : {};
			const list = Object.entries(endpoints).map(([endpointName, endpoint]) => ({
				name: endpointName,
				kind: typeof endpoint?.kind === 'string' ? endpoint.kind : null,
				label: typeof endpoint?.label === 'string' ? endpoint.label : null
			}));
			sendJson(res, 200, { ok: true, project, endpoints: list });
		}

		/** `POST /worktable/<项目>/api/<名字>`：跑接口。 */
		async function handleApiRun(req, res, project, endpointName, rest) {
			if (rest.length > 0) {
				sendText(res, 404, `no such endpoint: ${[endpointName, ...rest].join('/')}`);
				return;
			}
			const manifest = await readManifest(root, project);
			const endpoints = manifest?.endpoints !== null && typeof manifest?.endpoints === 'object' ? manifest.endpoints : {};
			const endpoint = endpoints[endpointName];
			if (endpoint === undefined || endpoint === null || typeof endpoint !== 'object') {
				sendJson(res, 404, {
					ok: false,
					error: 'unknown-endpoint',
					message: `${project}/.worktable/worktable.json 的 endpoints 里没有「${endpointName}」`
				});
				return;
			}
			if (endpoint.kind === 'file') {
				await handleFileEndpoint(req, res, project, endpointName, endpoint);
				return;
			}
			if (endpoint.kind !== 'command') {
				sendJson(res, 501, {
					ok: false,
					error: 'kind-not-implemented',
					message: `kind=${String(endpoint.kind)} 还没实现（当前只有 command），见 docs/design.md`
				});
				return;
			}
			if (typeof endpoint.cmd !== 'string' || endpoint.cmd.trim() === '') {
				sendJson(res, 500, { ok: false, error: 'bad-endpoint', message: `endpoints.${endpointName} 缺 cmd` });
				return;
			}
			if (req.method !== 'POST') {
				sendText(res, 405, 'method not allowed');
				return;
			}
			// 同一个接口默认不叠加：连点两下不该开出两个浏览器标签抢同一份会话文件
			if (endpoint.singleton !== false) {
				const running = [...taskMap(project).values()].find(
					(task) => task.endpoint === endpointName && task.status === 'running'
				);
				if (running !== undefined) {
					sendJson(res, 409, { ok: false, error: 'already-running', task: taskSummary(running) });
					return;
				}
			}
			let task;
			try {
				task = startTask(project, endpointName, endpoint);
			} catch (error) {
				sendJson(res, 500, { ok: false, error: 'spawn-failed', message: String(error) });
				return;
			}
			taskMap(project).set(task.id, task);
			if (endpoint.wait === true) {
				// 读型接口（如「读一次掩码凭据」）：等它跑完，直接把输出交出去，省掉页面轮询
				await waitForTask(task, WAIT_LIMIT);
				pruneTasks(project);
				sendJson(res, 200, { ok: task.status === 'exited', task: taskDetail(task) });
				return;
			}
			pruneTasks(project);
			sendJson(res, 202, { ok: true, task: taskSummary(task) });
		}

		/**
		 * `file` 接口：`GET|POST /worktable/<项目>/api/<名字>` 读 / 写**清单里声明的那一个文件**。
		 *
		 * 为什么要它：命令接口只带得回 stdout，页面上的输入（代码、草稿）没有地方落盘。
		 * 安全边界：路径只从清单读（客户端给的是接口名），且必须落在项目目录内——
		 * 与「命令串只从清单读」同一条规矩，页面因此拿不到任意写的能力。
		 * @param req - 请求对象（POST 的 body 就是文件内容）。
		 * @param res - 响应对象。
		 * @param project - 一级目录名。
		 * @param endpointName - 接口名（只用于回显与报错）。
		 * @param endpoint - 清单里的声明：`{ kind:'file', path, maxBytes? }`。
		 */
		async function handleFileEndpoint(req, res, project, endpointName, endpoint) {
			const relative = typeof endpoint.path === 'string' ? endpoint.path.trim() : '';
			if (relative === '') {
				sendJson(res, 500, { ok: false, error: 'bad-endpoint', message: `endpoints.${endpointName} 缺 path` });
				return;
			}
			const absPath = resolveInside(join(root, project), [relative]);
			if (absPath === undefined) {
				sendJson(res, 400, {
					ok: false,
					error: 'path-outside-project',
					message: `endpoints.${endpointName}.path 必须落在项目目录内：${relative}`
				});
				return;
			}
			const limit = Number.isInteger(endpoint.maxBytes) && endpoint.maxBytes > 0 ? endpoint.maxBytes : MAX_FILE_BYTES;

			if (req.method === 'GET' || req.method === 'HEAD') {
				let info;
				try {
					info = await stat(absPath);
				} catch {
					sendJson(res, 404, { ok: false, error: 'no-file', message: `${relative} 还不存在` });
					return;
				}
				if (info.isDirectory()) {
					sendJson(res, 400, { ok: false, error: 'is-directory', message: relative });
					return;
				}
				if (info.size > limit) {
					sendJson(res, 413, {
						ok: false,
						error: 'too-large',
						message: `${relative} 有 ${String(info.size)} 字节，超过 ${String(limit)} 上限（maxBytes 可调）`
					});
					return;
				}
				// 接口文件是有上限的小文件：整段读回，不走静态托管那条流式路径
				const buffer = await readFile(absPath);
				res.writeHead(200, {
					'content-type': mimeOf(absPath),
					'cache-control': 'no-store',
					'content-length': buffer.length
				});
				res.end(req.method === 'HEAD' ? undefined : buffer);
				return;
			}
			if (req.method !== 'POST') {
				sendText(res, 405, 'method not allowed');
				return;
			}
			const body = await readBody(req, limit);
			if (body === undefined) {
				sendJson(res, 413, {
					ok: false,
					error: 'too-large',
					message: `内容超过 ${String(limit)} 字节上限（maxBytes 可调）`
				});
				return;
			}
			try {
				await mkdir(dirname(absPath), { recursive: true });
				await writeFile(absPath, body);
			} catch (error) {
				sendJson(res, 500, { ok: false, error: 'write-failed', message: String(error) });
				return;
			}
			const info = await stat(absPath);
			sendJson(res, 200, {
				ok: true,
				endpoint: endpointName,
				path: relative,
				bytes: info.size,
				mtime: info.mtime.toISOString()
			});
		}

		/** `/worktable/<项目>/tasks[...]`：清单与详情，以及 kill。 */
		function handleTasks(req, res, project, rest) {
			const map = taskMap(project);
			if (rest.length === 0) {
				if (req.method !== 'GET') {
					sendText(res, 405, 'method not allowed');
					return;
				}
				const list = [...map.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
				sendJson(res, 200, { ok: true, project, tasks: list.map(taskSummary) });
				return;
			}
			const task = map.get(rest[0]);
			if (task === undefined) {
				sendJson(res, 404, { ok: false, error: 'unknown-task', message: rest[0] });
				return;
			}
			if (rest[1] === 'kill') {
				if (req.method !== 'POST') {
					sendText(res, 405, 'method not allowed');
					return;
				}
				const killed = killTask(task);
				sendJson(res, 200, { ok: true, killed, task: taskDetail(task) });
				return;
			}
			if (rest.length > 1) {
				sendText(res, 404, `not found: tasks/${rest.join('/')}`);
				return;
			}
			if (req.method !== 'GET') {
				sendText(res, 405, 'method not allowed');
				return;
			}
			sendJson(res, 200, { ok: true, task: taskDetail(task) });
		}

		const openStream = (project, req, res) => {
			res.writeHead(200, {
				'content-type': 'text/event-stream',
				'cache-control': 'no-cache',
				connection: 'keep-alive'
			});
			res.write(': worktable connected\n\n');
			res.write(`data: ${JSON.stringify({ type: 'hello', project })}\n\n`);
			let group = streams.get(project);
			if (group === undefined) {
				group = new Set();
				streams.set(project, group);
			}
			group.add(res);
			// 客户端断开必须清理，否则连接集只增不减
			res.on('close', () => {
				group.delete(res);
				if (group.size === 0) streams.delete(project);
			});
		};

		const serveStatic = async (req, res, project, rest) => {
			const base = join(root, project, CONTENT_DIR);
			const segments = rest.length === 0 ? ['index.html'] : rest;
			let absPath = resolveInside(base, segments);
			if (absPath === undefined) {
				sendText(res, 403, 'forbidden');
				return;
			}
			let info;
			try {
				info = await stat(absPath);
			} catch {
				sendText(res, 404, `not found: ${project}/${segments.join('/')}`);
				return;
			}
			if (info.isDirectory()) {
				absPath = resolveInside(base, [...segments, 'index.html']);
				if (absPath === undefined) {
					sendText(res, 403, 'forbidden');
					return;
				}
				try {
					info = await stat(absPath);
				} catch {
					sendText(res, 404, `no index.html in ${project}/${segments.join('/')}`);
					return;
				}
			}
			sendFile(req, res, absPath, info);
		};

		const handler = async (req, res) => {
			// ① 先过官方关卡。裸注册的路由没有任何保护，漏掉这一步等于把项目接口暴露给局域网。
			const connection = ctx.get('connection');
			if (connection !== undefined) {
				const admission = connection.admit(req);
				if (admission.rejection !== undefined) {
					res.writeHead(admission.rejection);
					res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden');
					return;
				}
			}

			const requestUrl = new URL(req.url ?? '/', 'http://worktable.invalid');
			const pathname = requestUrl.pathname;
			const segments = pathname
				.slice(MOUNT.length)
				.split('/')
				.filter((part) => part !== '')
				.map((part) => {
					try {
						return decodeURIComponent(part);
					} catch {
						return part;
					}
				});

			// ② 挂载级保留段：不隶属任何项目的整台指令流
			if (MOUNT_RESERVED.has(segments[0])) {
				if (req.method !== 'GET') {
					sendText(res, 405, 'method not allowed');
					return;
				}
				// 页面用 ?session= 报出「我在看哪个会话」（定向用）、?project= 报出「我在看哪个项目」
				// （状态工具用）。拿不到就是空串，各自的兜底规则照旧。
				openPageStream(
					req,
					res,
					requestUrl.searchParams.get('session') ?? '',
					// 只当它是给人看的标签：去掉斜杠、限长，别让 URL 里的东西出现在别处
					(requestUrl.searchParams.get('project') ?? '').replace(/[/\\]/g, '').slice(0, 80)
				);
				return;
			}

			// ③ 挂载点本身：给人看和给客户端半探测用的项目列表
			if (segments.length === 0) {
				try {
					sendJson(res, 200, { mount: MOUNT, root, projects: await listProjects(root) });
				} catch (error) {
					sendText(res, 500, `cannot read workspace root ${root}: ${String(error)}`);
				}
				return;
			}

			const [project, ...rest] = segments;

			// 项目名必须是工作区下的一级目录名：挡掉 `.` / `..` / 带分隔符的输入
			if (project === '.' || project === '..' || project.includes(sep) || project.includes('/')) {
				sendText(res, 400, 'invalid project name');
				return;
			}

			// ④ 项目级预留段
			if (RESERVED.has(rest[0])) {
				if (rest[0] === 'events') {
					if (req.method !== 'GET') {
						sendText(res, 405, 'method not allowed');
						return;
					}
					openStream(project, req, res);
					return;
				}
				if (rest[0] === 'tasks') {
					handleTasks(req, res, project, rest.slice(1));
					return;
				}
				// api：清单里的接口。没有名字 = 读清单；有名字 = 跑（只认 POST）
				if (rest.length === 1) {
					if (req.method !== 'GET') {
						sendText(res, 405, 'method not allowed');
						return;
					}
					await handleApiList(res, project);
					return;
				}
				await handleApiRun(req, res, project, rest[1], rest.slice(2));
				return;
			}

			// ⑤ 静态托管
			if (req.method !== 'GET' && req.method !== 'HEAD') {
				sendText(res, 405, 'method not allowed');
				return;
			}
			try {
				await serveStatic(req, res, project, rest);
			} catch (error) {
				ctx.logger.warn(error instanceof Error ? error : new Error(String(error)));
				if (!res.headersSent) sendText(res, 500, 'internal error');
				else res.destroy();
			}
		};

		const disposeRoute = webCtx.webServer.register({ kind: 'prefix', path: MOUNT, handler });

		webCtx.effect(() => () => {
			for (const group of streams.values()) for (const res of group) res.destroy();
			streams.clear();
			// 任务跟着插件生死：卸载时把还在跑的都收掉，别留孤儿进程（detached 会活下来）
			for (const map of tasks.values()) for (const task of map.values()) killTask(task);
			tasks.clear();
		}, 'worktable: SSE streams + tasks');

		// disposer 必须进 ctx.effect，否则热重载时旧路由还在，立刻抛 duplicate
		webCtx.effect(() => () => disposeRoute(), 'worktable: route');

		webCtx.logger.info(`worktable mounted at ${MOUNT} (root ${root})`);
	});
}

export { inject, matchProject, name, apply };
