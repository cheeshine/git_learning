// 项目名解析的离线自测：不联网、不起 DSH。
// 跑法：node test/match.mjs
import assert from 'node:assert/strict';

import { matchProject } from '../lib/index.js';

const projects = [
	{ name: 'dsh-metrics-plus', title: '用量看板 Plus' },
	{ name: 'dsh-worktable', title: 'dsh-worktable（自演示）' }
];

let passed = 0;
const cases = [
	['目录名精确命中', 'dsh-metrics-plus', { kind: 'one', name: 'dsh-metrics-plus' }],
	['清单标题精确命中', '用量看板 Plus', { kind: 'one', name: 'dsh-metrics-plus' }],
	['标题去掉空格与大小写', '用量看板plus', { kind: 'one', name: 'dsh-metrics-plus' }],
	['目录名大写与下划线', 'DSH_METRICS_PLUS', { kind: 'one', name: 'dsh-metrics-plus' }],
	['子串唯一命中', 'metrics', { kind: 'one', name: 'dsh-metrics-plus' }],
	['命中多个要报歧义', 'dsh', { kind: 'many' }],
	['查无此项', 'zzz-not-here', { kind: 'none' }]
];

for (const [label, query, expected] of cases) {
	const match = matchProject(projects, query);
	assert.equal(match.kind, expected.kind, `${label}：kind`);
	if (expected.name !== undefined) assert.equal(match.project.name, expected.name, `${label}：project`);
	passed += 1;
}

console.log(`match.mjs ${String(passed)} 项全过`);
