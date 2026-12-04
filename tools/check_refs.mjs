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
if (!fail) console.log(`REFS OK (${files.length} files)`);
process.exitCode = fail;
