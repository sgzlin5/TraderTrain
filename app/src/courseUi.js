import { escapeHtml } from './html.js';
import { kvGet, kvSet } from './db.js';
import { applyThemeMode, loadTheme, saveTheme } from './theme.js';
import { renderMarkdown } from './courseMarkdown.js';
import { uiEnabled, initUiKit, createButton } from './uiKit.js';
import { initI18n, applyDomI18n, t, getLocale, wireLanguageSelect } from './i18n.js';

const $ = id => document.getElementById(id);
const PROGRESS_KEY = 'course:progress';
const BOOKMARKS_KEY = 'course:bookmarks';
const LAST_KEY = 'course:last';

const state = {
  courses: [],
  lessons: [],
  content: new Map(),
  activeId: null,
  progress: {},
  bookmarks: new Set(),
  lastId: null,
  query: '',
  category: 'all',
};

async function loadStored() {
  try {
    const [progress, bookmarks, last] = await Promise.all([
      kvGet(PROGRESS_KEY), kvGet(BOOKMARKS_KEY), kvGet(LAST_KEY),
    ]);
    state.progress = progress && typeof progress === 'object' ? progress : {};
    state.bookmarks = new Set(Array.isArray(bookmarks) ? bookmarks : []);
    state.lastId = typeof last === 'string' ? last : null;
  } catch {
    state.progress = {};
    state.bookmarks = new Set();
    state.lastId = null;
  }
}

async function saveProgress() {
  try { await kvSet(PROGRESS_KEY, state.progress); } catch {}
}
async function saveBookmarks() {
  try { await kvSet(BOOKMARKS_KEY, [...state.bookmarks]); } catch {}
}
async function saveLast() {
  try { await kvSet(LAST_KEY, state.lastId || ''); } catch {}
}

async function loadCourses() {
  const indexPath = getLocale() === 'en-US' ? 'courses/index.en.json' : 'courses/index.json';
  const res = await fetch(new URL(indexPath, location.href));
  if (!res.ok) throw new Error(t('course.indexFailed', { status: res.status }));
  const data = await res.json();
  state.courses = Array.isArray(data.courses) ? data.courses : [];
  state.lessons = state.courses.flatMap(course => (course.lessons || []).map(lesson => ({
    ...lesson,
    courseId: course.id,
    courseTitle: course.title,
    courseCategory: course.category,
    courseTags: course.tags || [],
    courseSource: course.source || '',
    courseLicense: course.licenseNote || '',
  })));
  if (!state.lessons.length) throw new Error(t('course.noContent'));
  await Promise.all(state.lessons.map(async (lesson) => {
    const resLesson = await fetch(new URL(`courses/${lesson.file}`, location.href));
    if (!resLesson.ok) throw new Error(t('course.loadLessonFailed', { title: lesson.title }));
    state.content.set(lesson.id, await resLesson.text());
  }));
}

function lessonById(id) {
  return state.lessons.find(lesson => lesson.id === id) || null;
}

function lessonMatches(lesson) {
  if (state.category !== 'all' && lesson.courseCategory !== state.category) return false;
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    lesson.title, lesson.summary, lesson.pages, lesson.courseTitle,
    ...(lesson.tags || []), state.content.get(lesson.id) || '',
  ].join('\n').toLowerCase();
  return q.split(/\s+/).every(part => haystack.includes(part));
}

function syncThemeLabel() {
  const btn = $('courseTheme');
  if (btn) btn.textContent = document.documentElement.dataset.mode === 'light' ? '☀' : '☾';
}

function renderTheme(theme) {
  applyThemeMode(theme);
  syncThemeLabel();
}

async function toggleTheme() {
  const theme = document.documentElement.dataset.mode === 'light' ? 'dark' : 'light';
  renderTheme(theme);
  await saveTheme(theme);
}

function continueLearning() {
  const target = lessonById(state.lastId) || state.lessons.find(lesson => !state.progress[lesson.id]?.done) || state.lessons[0];
  if (target) selectLesson(target.id);
}

function actionButton({ id, text, variant = 'outline', size = 'sm', onClick, className = '', disabled = false }) {
  if (uiEnabled) {
    const btn = createButton({ text, variant, size, onClick, disabled });
    if (id) btn.el.id = id;
    if (className) btn.el.classList.add(...className.split(/\s+/).filter(Boolean));
    return btn.el;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  if (id) btn.id = id;
  btn.className = `course-btn${variant === 'default' ? ' primary' : ''}${className ? ` ${className}` : ''}`;
  btn.textContent = text;
  btn.disabled = !!disabled;
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

function setupKitControls() {
  if (!uiEnabled) return;
  const themeHost = document.querySelector('.db-meta');
  if (themeHost) {
    const langSelect = document.createElement('select');
    langSelect.id = 'langSelect';
    langSelect.className = 'db-lang';
    themeHost.append(langSelect);
    wireLanguageSelect(langSelect);
    applyDomI18n(themeHost);
    const themeBtn = createButton({ text: '', size: 'icon-sm', variant: 'ghost', label: t('common.themeToggle'), onClick: toggleTheme });
    themeBtn.el.id = 'courseTheme';
    themeHost.append(themeBtn.el);
    syncThemeLabel();
  }
  const continueSlot = $('courseContinue');
  if (continueSlot) {
    const btn = createButton({ text: t('course.continue'), variant: 'default', size: 'sm', onClick: continueLearning });
    btn.el.id = 'courseContinue';
    continueSlot.replaceWith(btn.el);
  }
}

function renderProgress() {
  const total = state.lessons.length;
  const done = state.lessons.filter(lesson => state.progress[lesson.id]?.done).length;
  const text = $('courseProgressText');
  const bar = $('courseProgress');
  if (text) text.textContent = `${done} / ${total}`;
  if (bar) bar.value = total ? Math.round((done / total) * 100) : 0;
}

function renderFilters() {
  const box = $('courseFilters');
  if (!box) return;
  const categories = [...new Set(state.courses.map(course => course.category).filter(Boolean))];
  const values = ['all', ...categories];
  box.innerHTML = values.map(value => `<button type="button" class="course-filter-btn${state.category === value ? ' on' : ''}" data-cat="${escapeHtml(value)}">${escapeHtml(value === 'all' ? t('course.all') : value)}</button>`).join('');
  box.querySelectorAll('[data-cat]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.category = btn.dataset.cat;
      renderFilters();
      renderCatalog();
    });
  });
}

function lessonRowHtml(lesson) {
  const done = !!state.progress[lesson.id]?.done;
  const active = lesson.id === state.activeId;
  const bookmarked = state.bookmarks.has(lesson.id);
  const order = lesson.order != null ? `${lesson.order}. ` : '';
  const meta = [lesson.pages, lesson.minutes ? t('course.minutes', { n: lesson.minutes }) : ''].filter(Boolean).join(' · ');
  return `<div class="course-lesson-row${active ? ' on' : ''}${done ? ' done' : ''}">
    <button type="button" class="course-lesson-btn" data-lesson="${escapeHtml(lesson.id)}">
      <span class="course-lesson-check" aria-hidden="true">${done ? '✓' : ''}</span>
      <span class="course-lesson-text"><strong>${escapeHtml(order)}${escapeHtml(lesson.title)}</strong><small>${escapeHtml(meta)}</small></span>
    </button>
    <button type="button" class="course-bookmark-btn${bookmarked ? ' on' : ''}" data-bookmark="${escapeHtml(lesson.id)}" aria-label="${bookmarked ? t('course.removeBookmark') : t('course.bookmark')}" title="${bookmarked ? t('course.removeBookmark') : t('course.bookmark')}">${bookmarked ? '★' : '☆'}</button>
  </div>`;
}

function renderCatalog() {
  const box = $('courseCatalog');
  if (!box) return;
  const groups = state.courses.map(course => {
    const lessons = state.lessons.filter(lesson => lesson.courseId === course.id && lessonMatches(lesson));
    if (!lessons.length) return '';
    const total = (course.lessons || []).length;
    return `<section class="course-group">
      <h2 class="course-group-title">${escapeHtml(course.title)}</h2>
      <p class="course-group-meta">${escapeHtml(course.category || '')}${course.level ? ` · ${escapeHtml(course.level)}` : ''} · ${escapeHtml(t('course.lessonsCount', { shown: lessons.length, total }))}</p>
      <p class="course-group-desc">${escapeHtml(course.description || '')}</p>
      ${lessons.map(lessonRowHtml).join('')}
    </section>`;
  }).join('');
  box.innerHTML = groups || `<p class="course-empty">${escapeHtml(t('course.emptyMatch'))}</p>`;
  box.querySelectorAll('[data-lesson]').forEach(btn => {
    btn.addEventListener('click', () => selectLesson(btn.dataset.lesson));
  });
  box.querySelectorAll('[data-bookmark]').forEach(btn => {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleBookmark(btn.dataset.bookmark);
    });
  });
}

function renderBookmarks() {
  const box = $('courseBookmarksBox');
  const list = $('courseBookmarks');
  if (!box || !list) return;
  const marked = state.lessons.filter(lesson => state.bookmarks.has(lesson.id));
  box.hidden = !marked.length;
  list.innerHTML = marked.map(lesson => `<button type="button" class="course-bookmark-link" data-open-bookmark="${escapeHtml(lesson.id)}">${escapeHtml(lesson.title)}</button>`).join('');
  list.querySelectorAll('[data-open-bookmark]').forEach(btn => {
    btn.addEventListener('click', () => selectLesson(btn.dataset.openBookmark));
  });
}

function renderReader() {
  const reader = $('courseReader');
  if (!reader) return;
  const lesson = lessonById(state.activeId);
  if (!lesson) {
    reader.innerHTML = `<p class="course-empty">${escapeHtml(t('course.selectLesson'))}</p>`;
    return;
  }
  const course = state.courses.find(item => item.id === lesson.courseId);
  const done = !!state.progress[lesson.id]?.done;
  const bookmarked = state.bookmarks.has(lesson.id);
  const index = state.lessons.findIndex(item => item.id === lesson.id);
  const prev = index > 0 ? state.lessons[index - 1] : null;
  const next = index >= 0 && index < state.lessons.length - 1 ? state.lessons[index + 1] : null;
  const tags = [...(lesson.tags || [])].filter((tag, i, arr) => arr.indexOf(tag) === i);
  const indicators = lesson.relatedIndicators || [];
  const contentHtml = renderMarkdown(state.content.get(lesson.id) || '');
  const related = indicators.length
    ? `<div class="course-related"><span>${escapeHtml(t('course.relatedIndicators'))}</span>${indicators.map(name => `<span class="course-chip">${escapeHtml(name)}</span>`).join('')}</div>`
    : '';
  const source = [course?.source, course?.licenseNote].filter(Boolean).map(escapeHtml).join(' · ');
  reader.innerHTML = `<header class="course-reader-head">
    <div class="course-reader-kicker">
      <span class="course-chip primary">${escapeHtml(lesson.courseCategory || t('nav.course'))}</span>
      ${lesson.pages ? `<span class="course-chip">${escapeHtml(lesson.pages)}</span>` : ''}
      ${lesson.minutes ? `<span class="course-chip">${escapeHtml(t('course.minutes', { n: lesson.minutes }))}</span>` : ''}
      ${tags.map(tag => `<span class="course-chip">${escapeHtml(tag)}</span>`).join('')}
    </div>
    <h1 class="course-reader-title">${escapeHtml(lesson.title)}</h1>
    ${lesson.summary ? `<p class="course-reader-summary">${escapeHtml(lesson.summary)}</p>` : ''}
    <div class="course-reader-actions" id="courseReaderActions"></div>
  </header>
  <div class="course-content">${contentHtml}</div>
  ${related}
  <footer class="course-lesson-footer">
    <span id="coursePrevSlot"></span>
    <span id="courseNextSlot"></span>
  </footer>
  ${source ? `<p class="course-source">${escapeHtml(t('course.source', { source }))}</p>` : ''}`;

  const actions = $('courseReaderActions');
  if (actions) {
    actions.append(
      actionButton({
        id: 'courseDoneBtn',
        text: done ? t('course.done') : t('course.markDone'),
        variant: done ? 'outline' : 'default',
        className: done ? 'is-done' : '',
        onClick: () => toggleDone(lesson.id),
      }),
      actionButton({
        id: 'courseBookmarkBtn',
        text: bookmarked ? t('course.bookmarked') : t('course.bookmark'),
        variant: 'outline',
        className: bookmarked ? 'is-bookmarked' : '',
        onClick: () => toggleBookmark(lesson.id),
      }),
    );
  }
  $('coursePrevSlot')?.replaceChildren(actionButton({
    id: 'coursePrev',
    text: t('course.prev'),
    variant: 'outline',
    disabled: !prev,
    onClick: () => { if (prev) selectLesson(prev.id); },
  }));
  $('courseNextSlot')?.replaceChildren(actionButton({
    id: 'courseNext',
    text: t('course.next'),
    variant: 'default',
    disabled: !next,
    onClick: () => { if (next) selectLesson(next.id); },
  }));
}

function selectLesson(id, { updateHash = true } = {}) {
  if (!lessonById(id)) return;
  state.activeId = id;
  state.lastId = id;
  void saveLast();
  if (updateHash) {
    const url = new URL(location.href);
    url.hash = `lesson/${encodeURIComponent(id)}`;
    globalThis.history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  renderCatalog();
  renderBookmarks();
  renderReader();
  if (updateHash) window.scrollTo({ top: 0, behavior: 'smooth' });
}

function toggleDone(id) {
  const lesson = lessonById(id);
  if (!lesson) return;
  const current = state.progress[id] || {};
  state.progress[id] = { ...current, done: !current.done, updatedAt: Date.now() };
  if (!state.progress[id].done) delete state.progress[id].done;
  void saveProgress();
  renderProgress();
  renderCatalog();
  renderReader();
}

function toggleBookmark(id) {
  if (!lessonById(id)) return;
  if (state.bookmarks.has(id)) state.bookmarks.delete(id);
  else state.bookmarks.add(id);
  void saveBookmarks();
  renderCatalog();
  renderBookmarks();
  renderReader();
}

function lessonFromHash() {
  const match = /^#lesson\/(.+)$/.exec(location.hash || '');
  if (!match) return '';
  try { return decodeURIComponent(match[1]); } catch { return ''; }
}

async function init() {
  await initI18n();
  applyDomI18n(document);
  wireLanguageSelect($('langSelect'));
  const ui = new URLSearchParams(location.search).get('ui');
  if (ui) {
    for (const link of document.querySelectorAll('a[href]')) {
      try {
        const url = new URL(link.href, location.href);
        url.searchParams.set('ui', ui);
        link.href = url.href;
      } catch {}
    }
  }
  const theme = await loadTheme();
  renderTheme(theme);
  if (uiEnabled) initUiKit(document.body);
  document.body.dataset.ui = uiEnabled ? 'vela' : 'legacy';
  if (uiEnabled) {
    setupKitControls();
  } else {
    $('courseTheme')?.addEventListener('click', toggleTheme);
    $('courseContinue')?.addEventListener('click', continueLearning);
  }
  const search = $('courseSearch');
  search?.addEventListener('input', () => {
    state.query = search.value;
    renderCatalog();
  });
  window.addEventListener('hashchange', () => {
    const id = lessonFromHash();
    if (id && id !== state.activeId && lessonById(id)) selectLesson(id, { updateHash: false });
  });
  try {
    await loadStored();
    await loadCourses();
    renderFilters();
    renderProgress();
    const initial = lessonFromHash() || state.lastId || state.lessons[0]?.id;
    state.activeId = lessonById(initial) ? initial : state.lessons[0]?.id || null;
    renderCatalog();
    renderBookmarks();
    renderReader();
    renderProgress();
  } catch (error) {
    const message = t('course.loadFailed', { error: error?.message || error });
    const catalog = $('courseCatalog');
    const reader = $('courseReader');
    if (catalog) catalog.innerHTML = `<p class="course-empty course-error">${escapeHtml(message)}</p>`;
    if (reader) reader.innerHTML = `<p class="course-empty course-error">${escapeHtml(message)}</p>`;
  }
}

void init();
