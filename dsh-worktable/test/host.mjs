// 宿主半离线自测：桩掉 ctx/webServer/tools，直接跑路由与「打开指令」链路。
// 不联网、不起 DSH，只读一次真实工作区列项目。
// 跑法：node test/host.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../lib/index.js';

/** 记录写入的最小响应桩。 */
function makeRes() {
	return {
		status: 0,
		headers: {},
		chunks: [],
		ended: false,
		destroyed: false,
		closeHandlers: [],
		writeHead(status, headers) {
			this.status = status;
			Object.assign(this.headers, headers ?? {});
			return this;
		},
		setHeader(key, value) {
			this.headers[key] = value;
		},
		write(chunk) {
			this.chunks.push(String(chunk));
			return true;
		},
		end(chunk) {
			if (chunk !== undefined) this.chunks.push(String(chunk));
			this.ended = true;
		},
		on(event, handler) {
			if (event === 'close') this.closeHandlers.push(handler);
		},
		/** 模拟浏览器关页：触发 close，连接应从活跃集合里摘掉。 */
		emitClose() {
			this.destroyed = true;
			for (const handler of this.closeHandlers) handler();
		},
		destroy() {
			this.destroyed = true;
		}
	};
}

const req = (method, url) => ({ method, url, headers: {} });
// 带 body 的桩请求：`file` 接口的 POST 内容走这里（真实现读的是 IncomingMessage 流）。
const reqBody = (method, url, body) => ({ method, url, headers: {}, body });

/** 桩一个 cordis 上下文：捕获路由、工具定义与 effect。 */
function makeCtx() {
	const captured = { route: undefined, tool: undefined, stateTool: undefined, logs: [] };
	const makeWebCtx = () => ({
		logger: {
			info: (m) => captured.logs.push(['info', String(m)]),
			warn: (m) => captured.logs.push(['warn', String(m)])
		},
		effect: (fn) => fn(),
		get: () => undefined,
		webServer: {
			register(route) {
				captured.route = route;
				return () => {
					captured.route = undefined;
				};
			}
		}
	});
	const makeToolCtx = () => ({
		logger: { info: () => {}, warn: () => {} },
		effect: (fn) => fn(),
		get: () => undefined,
		tools: {
			register(definition) {
				// 两个工具：open（切项目）与 state（读页面/任务状态）
				const slot = definition.name === 'worktable_state' ? 'stateTool' : 'tool';
				captured[slot] = definition;
				return () => {
					captured[slot] = undefined;
				};
			}
		}
	});
	const ctx = {
		logger: { info: () => {}, warn: () => {} },
		get: () => undefined,
		effect: (fn) => fn(),
		inject(names, callback) {
			callback(names.includes('tools') ? makeToolCtx() : makeWebCtx());
		}
	};
	return { ctx, captured };
}

let passed = 0;
async function check(label, fn) {
	await fn();
	passed += 1;
	console.log(`  ✓ ${label}`);
}

const { ctx, captured } = makeCtx();
apply(ctx, { root: '/home/<user>/workspace' });

const handler = captured.route.handler;

await check('挂了一条前缀路由 + 注册了 worktable_open', () => {
	assert.equal(captured.route.kind, 'prefix');
	assert.equal(captured.route.path, '/worktable');
	assert.equal(captured.tool.name, 'worktable_open');
	assert.deepEqual(captured.tool.parameters.required, ['project']);
});

await check('工具描述是一句话（≤60 字）', () => {
	const length = captured.tool.description.length;
	assert.ok(length <= 60, `描述 ${String(length)} 字，超了`);
});

await check('描述里不写具体项目名/标题（项目会改名）', async () => {
	const res = makeRes();
	await handler(req('GET', '/worktable'), res);
	const { projects } = JSON.parse(res.chunks.join(''));
	const text = captured.tool.description + captured.tool.parameters.properties.project.description;
	for (const project of projects) {
		assert.ok(!text.includes(project.name), `描述里出现了目录名 ${project.name}`);
		assert.ok(!text.includes(project.title), `描述里出现了标题 ${project.title}`);
	}
});

await check('GET /worktable 列出项目（带清单标题）', async () => {
	const res = makeRes();
	await handler(req('GET', '/worktable'), res);
	assert.equal(res.status, 200);
	const body = JSON.parse(res.chunks.join(''));
	const names = body.projects.map((p) => p.name);
	assert.ok(names.includes('dsh-metrics-plus'), '应包含 dsh-metrics-plus');
	assert.ok(names.includes('dsh-worktable'), '应包含 dsh-worktable');
	const metrics = body.projects.find((p) => p.name === 'dsh-metrics-plus');
	assert.equal(metrics.title, '用量看板 Plus');
});

await check('GET /worktable/events 开流并回 hello', async () => {
	const res = makeRes();
	await handler(req('GET', '/worktable/events'), res);
	assert.equal(res.status, 200);
	assert.match(res.headers['content-type'], /text\/event-stream/);
	assert.match(res.chunks.join(''), /: worktable connected/);
	assert.match(res.chunks.join(''), /"type":"hello"/);
	res.emitClose(); // 关页后不该再占着广播名单
});

const stream = makeRes();

await check('工具把 open 指令推给已连的页面', async () => {
	await handler(req('GET', '/worktable/events'), stream);
	const result = await captured.tool.execute({ project: '用量看板 Plus' });
	assert.equal(result.ok, true, JSON.stringify(result));
	assert.equal(result.project, 'dsh-metrics-plus');
	assert.equal(result.delivered, 1, '应送达 1 个连接');
	assert.match(result.message, /用量看板 Plus/);
});

await check('指令负载是 open + 项目名 + 标题', async () => {
	const frame = stream.chunks.find((chunk) => chunk.includes('"type":"open"'));
	assert.ok(frame !== undefined, '应写出一条 open 帧');
	const payload = JSON.parse(frame.replace(/^data: /, ''));
	assert.equal(payload.project, 'dsh-metrics-plus');
	assert.equal(payload.title, '用量看板 Plus');
});

await check('不在名单里的名字返回 not-found，并列出候选', async () => {
	const result = await captured.tool.execute({ project: '没有这个项目' });
	assert.equal(result.ok, false);
	assert.equal(result.error, 'not-found');
	assert.ok(result.available.includes('dsh-metrics-plus'));
});

await check('多个候选报歧义，不猜', async () => {
	const result = await captured.tool.execute({ project: 'dsh' });
	assert.equal(result.ok, false);
	assert.equal(result.error, 'ambiguous');
});

await check('没有页面连着时 delivered 为 0 且说清楚', async () => {
	const { ctx: freshCtx, captured: fresh } = makeCtx();
	apply(freshCtx, { root: '/home/<user>/workspace' });
	const result = await fresh.tool.execute({ project: 'dsh-worktable' });
	assert.equal(result.ok, true);
	assert.equal(result.delivered, 0);
	assert.match(result.message, /没有页面连着事件流/);
});

await check('POST /worktable/events 拒绝', async () => {
	const res = makeRes();
	await handler(req('POST', '/worktable/events'), res);
	assert.equal(res.status, 405);
});

// ── 按会话定向 ────────────────────────────────────────────────────
// 每条用例起**独立实例**：连接不能跨用例累积，否则「推给了几个」根本数不清。
/** 起一个干净实例，返回捕获到的路由与工具。 */
function freshHost() {
	const { ctx, captured } = makeCtx();
	apply(ctx, { root: '/home/<user>/workspace' });
	return captured;
}

/** 在给定实例上连一个页面，可带上它报出的会话。 */
async function pageOn(host, session) {
	const res = makeRes();
	const query = session === undefined ? '' : `?session=${encodeURIComponent(session)}`;
	await host.route.handler(req('GET', `/worktable/events${query}`), res);
	return res;
}

/** 该连接收到的最后一条 open 帧。 */
function lastOpen(res) {
	const frames = res.chunks.filter((chunk) => chunk.includes('"type":"open"'));
	return frames.length === 0 ? undefined : JSON.parse(frames[frames.length - 1].replace(/^data: /, ''));
}

await check('worktable_state：报出页面在看哪个项目', async () => {
	const host = freshHost();
	await host.route.handler(req('GET', '/worktable/events?session=sess-S&project=demo-project'), makeRes());
	const state = await host.stateTool.execute({});
	assert.equal(state.ok, true);
	const page = state.pages.find((item) => item.session === 'sess-S');
	assert.ok(page !== undefined, '应报出这个页面');
	assert.equal(page.project, 'demo-project');
	assert.match(state.message, /在看 demo-project/);
});

await check('worktable_state：项目的路径串会被削掉（别让 URL 里的东西回显）', async () => {
	const host = freshHost();
	await host.route.handler(req('GET', '/worktable/events?session=sess-P&project=..%2F..%2Fetc'), makeRes());
	const state = await host.stateTool.execute({});
	assert.equal(state.pages[0].project, '....etc');
});

await check('hello 会把页面报的会话回显出来（排障用）', async () => {
	const host = freshHost();
	const page = await pageOn(host, 'sess-A');
	assert.match(page.chunks.join(''), /"type":"hello","session":"sess-A"/);
	assert.equal(lastOpen(page), undefined, 'hello 不该带 open 帧');
});

await check('知道会话 → 只推给正在看该会话的页面', async () => {
	const host = freshHost();
	const mine1 = await pageOn(host, 'sess-A');
	const mine2 = await pageOn(host, 'sess-A');
	const otherB = await pageOn(host, 'sess-B');
	const otherC = await pageOn(host, 'sess-C');
	const result = await host.tool.execute({ project: '用量看板 Plus' }, { agent: { id: 'sess-A' } });
	assert.equal(result.mode, 'session');
	assert.equal(result.delivered, 2, '只有两个 sess-A 页面该收到');
	assert.equal(lastOpen(mine1)?.project, 'dsh-metrics-plus');
	assert.equal(lastOpen(mine2)?.project, 'dsh-metrics-plus');
	assert.equal(lastOpen(otherB), undefined, '看 sess-B 的页面不该被动到');
	assert.equal(lastOpen(otherC), undefined, '看 sess-C 的页面不该被动到');
	assert.match(result.message, /正在看本会话/);
});

await check('多页连着但都不匹配 → 一个都不动，并如实说清', async () => {
	const host = freshHost();
	const one = await pageOn(host, 'sess-X');
	const two = await pageOn(host, 'sess-Y');
	const result = await host.tool.execute({ project: 'dsh-worktable' }, { agent: { id: 'sess-Z' } });
	assert.equal(result.mode, 'miss');
	assert.equal(result.delivered, 0);
	assert.equal(lastOpen(one), undefined);
	assert.equal(lastOpen(two), undefined);
	assert.match(result.message, /都在看别的会话/);
});

await check('只有一页连着且会话不匹配 → 推给它（覆盖刚加载还没报会话的窗口）', async () => {
	const host = freshHost();
	const sole = await pageOn(host); // 不带 session：页面还没报出来
	const result = await host.tool.execute({ project: 'dsh-worktable' }, { agent: { id: 'sess-whatever' } });
	assert.equal(result.mode, 'sole-page');
	assert.equal(result.delivered, 1);
	assert.equal(lastOpen(sole)?.project, 'dsh-worktable');
	assert.match(result.message, /那个页面/);
});

await check('拿不到发起会话（exec 无 agent）→ 退回广播，并在返回里说明', async () => {
	const host = freshHost();
	await pageOn(host, 'sess-P');
	await pageOn(host, 'sess-Q');
	const result = await host.tool.execute({ project: 'dsh-worktable' });
	assert.equal(result.mode, 'broadcast');
	assert.equal(result.delivered, 2);
	assert.equal(result.session, '');
	assert.match(result.message, /只能广播/);
});

await check('关闭的页面会从定向名单里摘掉', async () => {
	const host = freshHost();
	const gone = await pageOn(host, 'sess-G');
	const stay = await pageOn(host, 'sess-G');
	await pageOn(host, 'sess-OTHER'); // 保持多页，避免走「只剩一页」的兜底而掩盖问题
	gone.emitClose();
	const result = await host.tool.execute({ project: 'dsh-worktable' }, { agent: { id: 'sess-G' } });
	assert.equal(result.mode, 'session');
	assert.equal(result.delivered, 1, '关掉的那个不该还算数');
	assert.equal(lastOpen(gone), undefined);
	assert.equal(lastOpen(stay)?.project, 'dsh-worktable');
});

// ── 项目接口（worktable.json 的 endpoints）与任务模型 ──────────────
// 在**临时工作区**里跑：不碰真实项目、不联网，命令全是 node -e，秒级结束。
/** 建一个临时工作区，里面只有一个项目 fixture。 */
async function fixtureRoot() {
	const root = await mkdtemp(join(tmpdir(), 'wt-fixture-'));
	const dir = join(root, 'demo', '.worktable');
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'index.html'), '<!doctype html><title>demo</title>');
	await writeFile(
		join(dir, 'worktable.json'),
		JSON.stringify({
			title: '演示项目',
			endpoints: {
				read: { kind: 'command', wait: true, cmd: 'node -e "process.stdout.write(JSON.stringify({ok:true,n:1}))"' },
				slow: { kind: 'command', cmd: 'node -e "console.log(1);setInterval(()=>{},1000)"' },
				once: { kind: 'command', cmd: 'node -e "console.log(2)"' },
				big: { kind: 'command', cmd: 'node -e "process.stdout.write(String(3).repeat(70000))"' },
				other: { kind: 'proxy', cmd: 'echo nope' },
				save: { kind: 'file', path: '.worktable/var/saved.txt' },
				fresh: { kind: 'file', path: '.worktable/var/fresh.txt' },
				tiny: { kind: 'file', path: '.worktable/var/tiny.txt', maxBytes: 4 },
				escape: { kind: 'file', path: '../outside.txt' },
				nopath: { kind: 'file' }
			}
		})
	);
	return root;
}

const fxRoot = await fixtureRoot();
const fx = (() => {
	const { ctx, captured } = makeCtx();
	apply(ctx, { root: fxRoot });
	return captured;
})();
const fxHandler = fx.route.handler;
const asJson = (res) => JSON.parse(res.chunks.join(''));
const call = async (method, url, body) => {
	const res = makeRes();
	await fxHandler(body === undefined ? req(method, url) : reqBody(method, url, body), res);
	return res;
};
/** 轮询任务直到它不再是 running（或超时）。 */
async function waitTask(id, ms = 5000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const body = asJson(await call('GET', `/worktable/demo/tasks/${id}`));
		if (body.task.status !== 'running' || Date.now() > deadline) return body.task;
		await new Promise((done) => setTimeout(done, 50));
	}
}

await check('GET /worktable/<项目>/api 列出清单里的接口（不带命令串）', async () => {
	const res = await call('GET', '/worktable/demo/api');
	assert.equal(res.status, 200);
	const body = asJson(res);
	assert.equal(body.ok, true);
	const names = body.endpoints.map((e) => e.name).sort();
	assert.deepEqual(names, ['big', 'escape', 'fresh', 'nopath', 'once', 'other', 'read', 'save', 'slow', 'tiny']);
	const read = body.endpoints.find((e) => e.name === 'read');
	assert.equal(read.kind, 'command');
	assert.equal(read.cmd, undefined, '清单接口不该把命令串回给客户端');
	assert.equal(body.endpoints.find((e) => e.name === 'save').kind, 'file');
	assert.equal(body.endpoints.find((e) => e.name === 'save').path, undefined, '也不该把文件路径回给客户端');
});

await check('wait 型接口：POST 跑完直接把输出交出来', async () => {
	const res = await call('POST', '/worktable/demo/api/read');
	assert.equal(res.status, 200);
	const body = asJson(res);
	assert.equal(body.ok, true);
	assert.equal(body.task.status, 'exited');
	assert.equal(body.task.exitCode, 0);
	assert.deepEqual(JSON.parse(body.task.output), { ok: true, n: 1 });
});

await check('未知接口 404、未实现的 kind 501、GET 跑接口 405', async () => {
	assert.equal((await call('POST', '/worktable/demo/api/nope')).status, 404);
	const other = asJson(await call('POST', '/worktable/demo/api/other'));
	assert.equal(other.error, 'kind-not-implemented');
	assert.equal((await call('GET', '/worktable/demo/api/read')).status, 405);
});

await check('file 接口：POST 写盘（父目录自动建）+ GET 读回原样', async () => {
	const wrote = await call('POST', '/worktable/demo/api/save', 'print(1)\n');
	assert.equal(wrote.status, 200);
	const body = asJson(wrote);
	assert.equal(body.ok, true);
	assert.equal(body.path, '.worktable/var/saved.txt');
	assert.equal(body.bytes, 9);
	assert.equal(await readFile(join(fxRoot, 'demo/.worktable/var/saved.txt'), 'utf8'), 'print(1)\n');
	const read = await call('GET', '/worktable/demo/api/save');
	assert.equal(read.status, 200);
	assert.equal(read.chunks.join(''), 'print(1)\n');
});

await check('file 接口：没写过的 404、越界 400、缺 path 500、超限 413、PUT 405', async () => {
	assert.equal((await call('GET', '/worktable/demo/api/fresh')).status, 404);
	assert.equal((await call('POST', '/worktable/demo/api/escape', 'x')).status, 400);
	assert.equal((await call('POST', '/worktable/demo/api/nopath', 'x')).status, 500);
	const tooBig = await call('POST', '/worktable/demo/api/tiny', '12345');
	assert.equal(tooBig.status, 413);
	assert.equal(asJson(tooBig).error, 'too-large');
	assert.equal((await call('GET', '/worktable/demo/api/tiny')).status, 404, '超限的内容不该落盘');
	assert.equal((await call('PUT', '/worktable/demo/api/save')).status, 405);
});

await check('file 接口：写哪里只认清单，body 里的路径串就是普通内容', async () => {
	await call('POST', '/worktable/demo/api/save', '../escape.txt');
	assert.equal(await readFile(join(fxRoot, 'demo/.worktable/var/saved.txt'), 'utf8'), '../escape.txt');
	await assert.rejects(stat(join(fxRoot, 'escape.txt')), 'body 不该能指定写盘位置');
});

await check('非 wait 型接口：202 + 任务 id，输出自己拉', async () => {
	const res = await call('POST', '/worktable/demo/api/once');
	assert.equal(res.status, 202);
	const { task } = asJson(res);
	assert.equal(task.status, 'running');
	assert.equal(task.endpoint, 'once');
	assert.match(task.cwd, /demo$/);
	const done = await waitTask(task.id);
	assert.equal(done.status, 'exited');
	assert.equal(done.output.trim(), '2');
});

await check('输出超过上限：截头部并打 truncated 标记', async () => {
	const { task } = asJson(await call('POST', '/worktable/demo/api/big'));
	const done = await waitTask(task.id);
	assert.equal(done.truncated, true);
	assert.equal(done.output.length, 64 * 1024);
});

await check('同一接口在跑时不叠加：409 + 指回那个任务', async () => {
	const first = asJson(await call('POST', '/worktable/demo/api/slow')).task;
	const again = await call('POST', '/worktable/demo/api/slow');
	assert.equal(again.status, 409);
	const body = asJson(again);
	assert.equal(body.error, 'already-running');
	assert.equal(body.task.id, first.id);
	// 输出是流式到的：等它吐出来（最多 2 秒），别拿刚 spawn 的空缓冲当失败
	let running = asJson(await call('GET', `/worktable/demo/tasks/${first.id}`));
	for (let i = 0; i < 40 && running.task.output === ''; i += 1) {
		await new Promise((done) => setTimeout(done, 50));
		running = asJson(await call('GET', `/worktable/demo/tasks/${first.id}`));
	}
	assert.equal(running.task.status, 'running');
	assert.match(running.task.output, /1/);
});

await check('worktable_state：报出刚跑过的任务与它的输出尾巴', async () => {
	const done = asJson(await call('POST', '/worktable/demo/api/once'));
	const finished = await waitTask(done.task.id);
	assert.equal(finished.status, 'exited');
	const state = await fx.stateTool.execute({});
	const task = state.tasks.find((item) => item.project === 'demo' && item.endpoint === 'once');
	assert.ok(task !== undefined, '应报出刚跑的任务');
	assert.equal(task.status, 'exited');
	assert.match(task.output, /2/);
	assert.match(state.message, /最近任务/);
});

await check('停任务：kill 后进程组收掉，状态落 killed', async () => {
	const list = asJson(await call('GET', '/worktable/demo/tasks'));
	const running = list.tasks.find((t) => t.endpoint === 'slow');
	assert.ok(running !== undefined, '应能列出正在跑的任务');
	const killed = asJson(await call('POST', `/worktable/demo/tasks/${running.id}/kill`));
	assert.equal(killed.ok, true);
	const done = await waitTask(running.id);
	assert.equal(done.status, 'killed');
});

await check('任务列表与详情：404 与只读方法', async () => {
	assert.equal((await call('GET', '/worktable/demo/tasks/zzz')).status, 404);
	assert.equal((await call('POST', '/worktable/demo/tasks')).status, 405);
	const list = asJson(await call('GET', '/worktable/demo/tasks'));
	assert.ok(list.tasks.length >= 3);
	assert.equal(list.tasks[0].output, undefined, '列表不带输出');
});

// 真项目走一遍：验清单解析 + spawn + 掩码链路通（只读文件、只断言掩码形态，不碰原值）
const real = (() => {
	const { ctx, captured } = makeCtx();
	apply(ctx, { root: '/home/<user>/workspace' });
	return captured;
})();

await check('真项目 dsh-metrics-plus：credentials 接口回三家掩码凭据', async () => {
	const res = makeRes();
	await real.route.handler(req('POST', '/worktable/dsh-metrics-plus/api/credentials'), res);
	const body = JSON.parse(res.chunks.join(''));
	assert.equal(body.ok, true, body.task?.output ?? JSON.stringify(body));
	const parsed = JSON.parse(body.task.output);
	assert.equal(parsed.credentials.length, 3);
	for (const item of parsed.credentials) {
		assert.ok(['mimo', 'tokenrhythm', 'intern-ai'].includes(item.provider), item.provider);
		if (item.present) {
			assert.ok(item.preview.includes('******'), `${item.provider} 的 preview 没打码`);
			assert.ok(item.preview.length < item.length, `${item.provider} 的 preview 不该和原值一样长`);
		}
	}
});

await rm(fxRoot, { recursive: true, force: true });

console.log(`host.mjs ${String(passed)} 项全过`);
