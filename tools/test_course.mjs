import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { renderMarkdown, safeImageSrc } from '../app/src/courseMarkdown.js';

const root = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('course markdown renders headings, lists, tables, blockquotes and tasks safely', () => {
  const html = renderMarkdown(`## 标题
> 重点 **内容**

- 项目一
- [x] 已完成
- [ ] 未完成

| 名称 | 说明 |
| --- | --- |
| BOS | 结构突破 |

\`\`\`pine
strategy("demo")
\`\`\``);
  assert.match(html, /<h3>标题<\/h3>/);
  assert.match(html, /<blockquote><p>重点 <strong>内容<\/strong><\/p><\/blockquote>/);
  assert.match(html, /<li>项目一<\/li>/);
  assert.match(html, /type="checkbox" disabled checked/);
  assert.match(html, /<table>/);
  assert.match(html, /<th>名称<\/th>/);
  assert.match(html, /<code class="language-pine">strategy\(&quot;demo&quot;\)<\/code>/);
});

test('course markdown escapes raw HTML and rejects unsafe images', () => {
  const html = renderMarkdown('<script>alert(1)</script>\n\n![bad](javascript:alert(1))\n\n![x](courses/../secret.jpg)');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('javascript:alert'));
  assert.ok(!html.includes('secret.jpg'));
  assert.equal(safeImageSrc('courses/smc/trading-hub-3/assets/01-impulse-correction.jpg'), 'courses/smc/trading-hub-3/assets/01-impulse-correction.jpg');
  assert.equal(safeImageSrc('courses/../x.jpg'), '');
  assert.equal(safeImageSrc('https://example.com/x.jpg'), '');
  const figure = renderMarkdown('![示意图](courses/smc/trading-hub-3/assets/01-impulse-correction.jpg)');
  assert.match(figure, /<figure class="course-figure"><img src="courses\/smc\/trading-hub-3\/assets\/01-impulse-correction\.jpg"/);
});

test('course index and lesson assets are present', () => {
  const index = JSON.parse(read('app/courses/index.json'));
  assert.ok(Array.isArray(index.courses) && index.courses.length >= 2);
  const course = index.courses.find(item => item.id === 'smc-trading-hub-3');
  assert.ok(course);
  assert.ok(course.lessons.length >= 8);
  const ictCourse = index.courses.find(item => item.id === 'ict-market-structure-crt');
  assert.ok(ictCourse);
  assert.equal(ictCourse.lessons.length, 3);
  assert.deepEqual(ictCourse.lessons.map(lesson => lesson.id), ['ict-ms-01', 'ict-tcrt-02', 'ict-crt-03']);
  for (const item of index.courses) {
    for (const lesson of item.lessons) {
      const file = path.join(root, 'app/courses', lesson.file);
      assert.ok(fs.existsSync(file), `missing lesson ${lesson.file}`);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.trim().length > 50, `lesson too short: ${lesson.file}`);
      for (const match of text.matchAll(/!\[[^\]]*\]\((courses\/[^)]+)\)/g)) {
        assert.ok(fs.existsSync(path.join(root, 'app', match[1])), `missing image ${match[1]}`);
      }
    }
  }
  const enIndex = JSON.parse(read('app/courses/index.en.json'));
  assert.ok(Array.isArray(enIndex.courses) && enIndex.courses.length === index.courses.length);
  for (const item of enIndex.courses) {
    const zhItem = index.courses.find(course => course.id === item.id);
    assert.ok(zhItem);
    assert.equal(item.lessons.length, zhItem.lessons.length);
    for (const lesson of item.lessons) {
      const file = path.join(root, 'app/courses', lesson.file);
      assert.ok(fs.existsSync(file), `missing English lesson ${lesson.file}`);
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(text.trim().length > 100, `English lesson too short: ${lesson.file}`);
      for (const match of text.matchAll(/!\[[^\]]*\]\((courses\/[^)]+)\)/g)) {
        assert.ok(fs.existsSync(path.join(root, 'app', match[1])), `missing image ${match[1]}`);
      }
    }
  }
  assert.match(read('app/src/courseUi.js'), /getLocale\(\) === 'en-US' \? 'courses\/index\.en\.json' : 'courses\/index\.json'/);

  const html = read('app/course.html');
  assert.match(html, /href="course\.css"/);
  assert.match(html, /src="src\/courseUi\.js"/);
  assert.match(html, /document\.body\.dataset\.uiKit = 'on'/);
  assert.match(read('app/src/courseUi.js'), /initUiKit\(document\.body\)/);
  assert.match(read('app/src/courseUi.js'), /document\.body\.dataset\.ui = uiEnabled \? 'vela' : 'legacy'/);
  assert.match(read('app/course.css'), /body\[data-ui-kit="on"\] \.course-reader/);
  assert.ok(!read('app/src/courseUi.js').includes('打开交易台'));
  assert.match(read('app/dashboard.html'), /href="course\.html"[^>]*data-i18n="nav\.course"/);
  assert.match(read('app/src/setupPage.js'), /href="course\.html"[^>]*data-i18n="nav\.course"/);
  assert.match(read('tools/serve.py'), /\["app", "course\.html"\]/);
  assert.match(read('tools/serve.py'), /rel\[1\] == "courses"/);
});
