#!/usr/bin/env node
// 引用体检：逐模块扫描未定义引用（使用仓库 ESLint 的词法作用域规则）
import fs from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import config from '../eslint.config.js';

const dir = path.resolve('app/src');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort();
const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [{
  ...config[0], files: ['**/*.js'], rules: { 'no-undef': 'error' }
}] });
let fail = 0;
for (const f of files) {
  const text = fs.readFileSync(path.join(dir, f), 'utf8');
  const [result] = await eslint.lintText(text, { filePath: path.join(dir, f) });
  const errors = result.messages.filter(m => m.severity === 2);
  if (errors.length) {
    console.log(`WARN ${f}: ${errors.map(m => `${m.line}:${m.column} ${m.message}`).join('; ')}`);
    fail = 1;
  }
}
// 页面侧禁止裸包名：@luxalgo/* 必须经 tools/*-entry.mjs 预打包后从 app/vendor 引入，
// 否则浏览器解析失败会带垮整页 boot。
const BARE = /from\s+['"]@luxalgo\//;
// 允许名单：这些是"打包源"，由 package.json 的 build:* 脚本产出 app/vendor 下的 bundle。
const BUNDLED_SOURCES = new Set(['journalAdapter.js']);   // npm run build:journal
for (const f of files) {
  if (BUNDLED_SOURCES.has(f)) continue;
  const text = fs.readFileSync(path.join(dir, f), 'utf8');
  const hit = text.split(/\r?\n/).findIndex(line => BARE.test(line) && !line.trim().startsWith('//'));
  if (hit >= 0) {
    console.log(`WARN ${f}:${hit + 1} bare package import — bundle it via tools/*-entry.mjs`);
    fail = 1;
  }
}
if (!fail) console.log(`REFS OK (${files.length} files)`);
process.exitCode = fail;
