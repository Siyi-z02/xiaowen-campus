'use strict';
/* ============================================================================
 *  晓问校园 · 学习工作台（前端）
 *  ---------------------------------------------------------------------------
 *  课表 / 待办 / 今日安排 / 知识点。与 index.html 里的聊天共存：
 *    · openWorkbench()  切换主区到工作台
 *    · 对话里的「学习助理」结果由 wbRenderTool() 渲染成卡片
 *    · 所有写操作都走 server.js 的 /api/wb/* 接口
 * ==========================================================================*/

const WB = {
  summary: null,
  week: null,
  weekNo: 0,
  courses: [],
  todos: null,
  knowledge: null,
  exams: null,
  grades: null,
  prompts: null,
  usage: null,
  ai: null,
  aiSources: [],
  aiLast: null,
  view: 'today',
  todoFilter: 'open',
  category: '',
  gradeTerm: '',
  search: '',
  importDraft: null,
  todoDraft: null,
  quiz: null,
  loading: false,
  pending: false
};

const WB_PANELS = {
  today: { title: '今日日程', sub: '当天课程、待办与复习', crumb: '课程 · 待办 · 复习' },
  schedule: { title: '课表', sub: '按教学周查看与调整', crumb: '本周课程 · 周次切换 · ICS' },
  exams: { title: '考试', sub: '考试时间、地点与座位', crumb: '倒计时 · 考场 · 座位' },
  grades: { title: '成绩', sub: 'GPA、学分与课程成绩', crumb: '加权 GPA · 学分 · 均分' },
  todos: { title: '待办', sub: '按截止时间管理', crumb: '逾期 · 今天 · 本周' },
  knowledge: { title: '知识库', sub: '按课程归档与复习', crumb: '课程分类 · 遗忘曲线复习' },
  prompts: { title: '提示词模板', sub: '常用问法一键填入输入框', crumb: '自定义清单 · 一键使用' },
  usage: { title: '用量统计', sub: '最近的提问与功能使用', crumb: '每日提问 · 功能分布' },
  settings: { title: '设置', sub: '学期、提醒与本地数据', crumb: '学期 · 通知 · 数据' }
};

let wbReminderTimer = null;
let wbSearchTimer = null;

/* AI 回答缓存：每条回答单独保存引用与正文，避免点旧回答时串到最新一条 */
const AI_CACHE = new Map();
let wbAiSeq = 0;

/* ========================================================================== *
 *  工具
 * ========================================================================== */

const wb$ = (s) => document.querySelector(s);
const wbEsc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function wbVal(id) {
  const el = document.getElementById(id);
  return el ? el.value : '';
}
function wbPad(n) { return String(n).padStart(2, '0'); }
function wbYmd(d) { return `${d.getFullYear()}-${wbPad(d.getMonth() + 1)}-${wbPad(d.getDate())}`; }
function wbToast(msg) {
  if (typeof window.toast === 'function') window.toast(msg);
  else console.log(msg);
}

async function wbReq(path, opts = {}) {
  const headers = {};
  const token = localStorage.getItem('xw_token') || '';
  if (token) headers.Authorization = 'Bearer ' + token;
  const isForm = typeof FormData !== 'undefined' && opts.body instanceof FormData;
  if (opts.body && !isForm) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  if (!res.ok) throw new Error((data && data.error) || ('请求失败 ' + res.status));
  return data;
}

/* ========================================================================== *
 *  打开 / 关闭工作台
 * ========================================================================== */

function openWorkbench(view) {
  const app = document.getElementById('app');
  const main = document.querySelector('main.main');
  const section = document.getElementById('workbench');
  if (!app || !main || !section || app.classList.contains('hidden')) return;

  closeHall();
  app.classList.add('wb-mode');
  main.classList.add('wb-on');
  section.classList.remove('hidden');

  document.querySelectorAll('.side .nav-item').forEach((el) => el.classList.remove('active'));
  const nav = document.getElementById('navHall');
  if (nav) nav.classList.add('active');

  if (view) WB.view = view;
  wbUpdateHeader();
  document.querySelectorAll('.wb-tab').forEach((el) => {
    el.classList.toggle('on', el.dataset.wb === WB.view);
  });
  wbRefresh();
  wbStartReminders();
}

function closeWorkbench() {
  const app = document.getElementById('app');
  const main = document.querySelector('main.main');
  const section = document.getElementById('workbench');
  if (!app || !main || !section) return;
  if (!app.classList.contains('wb-mode')) return;

  app.classList.remove('wb-mode');
  main.classList.remove('wb-on');
  section.classList.add('hidden');
  wbCloseModal();
  closeHall();

  document.querySelectorAll('.side .nav-item').forEach((el) => el.classList.remove('active'));
  const navChat = document.getElementById('navChat');
  if (navChat) navChat.classList.add('active');

  const crumb = document.querySelector('.topbar .crumb');
  if (crumb && crumb.dataset.wbOrig) {
    crumb.innerHTML = crumb.dataset.wbOrig;
    delete crumb.dataset.wbOrig;
  }
}

function wbSwitch(view) {
  closeHall();
  WB.view = view;
  document.querySelectorAll('.wb-tab').forEach((el) => {
    el.classList.toggle('on', el.dataset.wb === view);
  });
  if (view === 'schedule' && !WB.weekNo && WB.summary) WB.weekNo = WB.summary.week;
  wbUpdateHeader();
  wbRefresh();
}

function wbUpdateHeader() {
  const meta = WB_PANELS[WB.view] || WB_PANELS.today;
  const title = document.getElementById('wbPanelTitle');
  if (title) title.textContent = meta.title;
  const crumb = document.querySelector('.topbar .crumb');
  const app = document.getElementById('app');
  const inWorkbench = app && app.classList.contains('wb-mode');
  if (crumb && inWorkbench) {
    if (!crumb.dataset.wbOrig) crumb.dataset.wbOrig = crumb.innerHTML;
    crumb.innerHTML = `<i class="live"></i> 功能大厅 <span class="sep">/</span><span class="soft">${wbEsc(meta.title)} · ${wbEsc(meta.crumb)}</span>`;
  }
  const actions = document.getElementById('wbActions');
  if (!actions) return;
  const hallBtn = `<button class="wb-btn" onclick="openHall()"><svg class="ic" viewBox="0 0 24 24"><use href="#i-grid"/></svg> 功能大厅</button>`;
  const map = {
    today: `<button class="wb-btn" onclick="wbSwitch('settings')">学期设置</button><button class="wb-btn primary" onclick="wbAddTodoOpen()">＋ 新建待办</button>`,
    schedule: `<button class="wb-btn" onclick="wbImportOpen()">导入课表</button><button class="wb-btn primary" onclick="wbAddCourseOpen()">＋ 添加课程</button>`,
    exams: `<button class="wb-btn" onclick="wbDownloadIcs('exams')">导出 ICS</button><button class="wb-btn primary" onclick="wbExamModal()">＋ 新建考试</button>`,
    grades: `<button class="wb-btn" onclick="wbExportJson()">导出数据</button><button class="wb-btn primary" onclick="wbGradeModal()">＋ 录入成绩</button>`,
    todos: `<button class="wb-btn" onclick="wbDownloadIcs('todos')">导出 ICS</button><button class="wb-btn primary" onclick="wbAddTodoOpen()">＋ 新建待办</button>`,
    knowledge: `<button class="wb-btn" onclick="wbQuizStart()">开始自测</button><button class="wb-btn primary" onclick="wbAddKnowledgeOpen()">＋ 记知识点</button>`,
    prompts: `<button class="wb-btn primary" onclick="wbPromptModal()">＋ 新建提示词</button>`,
    usage: `<button class="wb-btn" onclick="wbRefresh()">刷新数据</button>`,
    settings: `<button class="wb-btn" onclick="wbAbout()">使用说明</button>`
  };
  actions.innerHTML = hallBtn + (map[WB.view] || '');
}

/* ========================================================================== *
 *  功能大厅（右侧抽屉）
 * ========================================================================== */

function openHall() {
  const app = document.getElementById('app');
  if (!app || app.classList.contains('hidden')) return;
  wbRenderHall();
  const hall = document.getElementById('hall');
  const mask = document.getElementById('hallMask');
  if (hall) hall.classList.remove('hidden');
  if (mask) mask.classList.remove('hidden');
  wbBootstrap().then(() => wbRenderHall()).catch(() => {});
}

function closeHall() {
  const hall = document.getElementById('hall');
  const mask = document.getElementById('hallMask');
  if (hall) hall.classList.add('hidden');
  if (mask) mask.classList.add('hidden');
}

function hallGo(view) {
  closeHall();
  openWorkbench(view);
}

function wbRenderHall() {
  const body = document.getElementById('hallBody');
  if (!body) return;
  const s = WB.summary;
  const stats = (s && s.stats) || {};
  const badge = (text, cls) => text
    ? `<span class="hc-badge ${cls || ''}">${wbEsc(text)}</span>`
    : '';

  const groups = [
    {
      label: '学习安排',
      items: [
        {
          key: 'today', icon: 'i-clock', cls: 'c-brand', title: '今日日程',
          desc: '下一节课与今日课程安排',
          badge: s ? (stats.todayCourses ? `今日 ${stats.todayCourses} 节` : '今日无课') : ''
        },
        {
          key: 'schedule', icon: 'i-cal', cls: 'c-teal', title: '课表',
          desc: '按教学周查看每天的课',
          badge: s ? s.weekLabel : ''
        },
        {
          key: 'exams', icon: 'i-exam', cls: 'c-pink', title: '考试',
          desc: '临近考试的时间、地点与座位',
          badge: s && s.nextExam
            ? (s.nextExam.daysLeft === 0 ? '今天考试' : `${s.nextExam.daysLeft} 天后`)
            : '暂无考试',
          badgeCls: s && s.nextExam && s.nextExam.daysLeft <= 7 ? 'hot' : ''
        },
        {
          key: 'grades', icon: 'i-chart', cls: 'c-amber', title: '成绩',
          desc: 'GPA、学分与最近成绩概览',
          badge: stats.gpa ? `GPA ${stats.gpa}` : '暂无成绩',
          badgeCls: stats.gpa ? 'ok' : ''
        }
      ]
    },
    {
      label: '效率工具',
      items: [
        {
          key: 'todos', icon: 'i-todo', cls: 'c-amber', title: '待办',
          desc: '逾期置顶，按今天 / 明天分组',
          badge: s ? (stats.todosOpen ? `${stats.todosOpen} 项未完成` : '已清空') : '',
          badgeCls: stats.todosOpen ? '' : 'ok'
        },
        {
          key: 'knowledge', icon: 'i-note', cls: 'c-purple', title: '知识库',
          desc: '按课程归类，可搜可展开全文',
          badge: s ? `${stats.knowledge} 条${stats.reviewDue ? ` · ${stats.reviewDue} 待复习` : ''}` : ''
        }
      ]
    },
    {
      label: '系统',
      items: [
        {
          key: 'prompts', icon: 'i-command', cls: 'c-brand', title: '提示词模板',
          desc: '常用问法一键填入输入框',
          badge: s ? `${stats.prompts} 条` : ''
        },
        {
          key: 'usage', icon: 'i-chart', cls: 'c-teal', title: '用量统计',
          desc: '每日提问次数与功能使用分布',
          badge: s ? `今日 ${stats.usageToday || 0} 次` : ''
        },
        {
          key: 'settings', icon: 'i-gear', cls: 'c-purple', title: '设置',
          desc: '学期、提醒与本地数据',
          badge: ''
        }
      ]
    }
  ];

  body.innerHTML = groups.map((g) => `
    <div class="hall-group">${wbEsc(g.label)}</div>
    ${g.items.map((it) => `
      <button class="hall-card ${it.cls || ''}" onclick="hallGo('${it.key}')">
        <span class="hc-ic"><svg class="ic" viewBox="0 0 24 24"><use href="#${it.icon}"/></svg></span>
        <span class="hc-txt">
          <b>${wbEsc(it.title)} ${badge(it.badge, it.badgeCls)}</b>
          <span>${wbEsc(it.desc)}</span>
        </span>
        <svg class="ic hc-arrow" viewBox="0 0 24 24"><use href="#i-arrow"/></svg>
      </button>`).join('')}
  `).join('');
}

/* ========================================================================== *
 *  数据加载
 * ========================================================================== */

async function wbRefresh() {
  const body = document.getElementById('wbBody');
  if (!body) return;
  if (WB.loading) { WB.pending = true; return; }
  WB.loading = true;
  try {
    const kq = `/api/wb/knowledge?q=${encodeURIComponent(WB.search)}&category=${encodeURIComponent(WB.category)}`;
    const gq = `/api/wb/grades?term=${encodeURIComponent(WB.gradeTerm)}`;
    const [summary, courses, todos, knowledge, exams, grades, prompts, usage, ai] = await Promise.all([
      wbReq('/api/wb/summary'),
      wbReq('/api/wb/courses'),
      wbReq('/api/wb/todos?status=' + encodeURIComponent(WB.todoFilter)),
      wbReq(kq),
      wbReq('/api/wb/exams'),
      wbReq(gq),
      wbReq('/api/wb/prompts'),
      wbReq('/api/wb/usage?days=14'),
      wbReq('/api/ai/config').catch(() => ({ config: null }))
    ]);
    WB.summary = summary;
    WB.courses = courses.courses || [];
    WB.todos = todos;
    WB.knowledge = knowledge;
    WB.exams = exams;
    WB.grades = grades;
    WB.prompts = prompts;
    WB.usage = usage;
    WB.ai = ai.config;
    if (!WB.weekNo) WB.weekNo = summary.week || 1;
    WB.week = await wbReq('/api/wb/schedule?week=' + WB.weekNo);
    wbUpdateChrome();
    wbRender();
    wbCheckReminders();
  } catch (e) {
    body.innerHTML = `<div class="wb-card"><div class="wb-empty"><b>工作台加载失败</b>${wbEsc(e.message)}<br>请确认本地服务已启动。</div></div>`;
  } finally {
    WB.loading = false;
    if (WB.pending) { WB.pending = false; wbRefresh(); }
  }
}

async function wbBootstrap() {
  const app = document.getElementById('app');
  // 登录页（既没有登录态、也没进入应用）不预取，避免给访客建一份演示数据
  if (app && app.classList.contains('hidden') && !localStorage.getItem('xw_token')) return;
  try {
    const s = await wbReq('/api/wb/summary');
    WB.summary = s;
    if (!WB.weekNo) WB.weekNo = s.week || 1;
    wbUpdateChrome();
  } catch (_) {}
}

/* ========================================================================== *
 *  顶栏 / 徽标 / 欢迎页统计
 * ========================================================================== */

function wbUpdateChrome() {
  const s = WB.summary;
  const term = document.getElementById('wbTerm');
  if (term) {
    term.textContent = s
      ? `${s.term.name} · ${s.weekLabel} · ${s.dateLabel} ${s.weekdayName}`
      : '课表、待办、今日安排与知识点';
  }

  const cnt = document.getElementById('hallCnt');
  if (cnt && s) cnt.textContent = s.stats.todosOpen ? `${s.stats.todosOpen} 待办` : '已清空';

  wbUpdateHeader();

  const todoDot = document.getElementById('wbTodoDot');
  if (todoDot && s) {
    todoDot.textContent = s.stats.todosOpen;
    todoDot.classList.toggle('show', s.stats.todosOpen > 0);
    todoDot.classList.toggle('hot', s.stats.todosOpen > 0);
  }
  const knowDot = document.getElementById('wbKnowDot');
  if (knowDot && s) {
    knowDot.textContent = s.stats.reviewDue;
    knowDot.classList.toggle('show', s.stats.reviewDue > 0);
    knowDot.classList.toggle('hot', s.stats.reviewDue > 0);
  }

  const promo = document.getElementById('wbPromoStats');
  if (promo && s) {
    promo.innerHTML = `
      <div class="wb-promo-stat"><b>${s.stats.todayCourses}</b><span>今日课程</span></div>
      <div class="wb-promo-stat"><b>${s.stats.todosOpen}</b><span>待办</span></div>
      <div class="wb-promo-stat"><b>${s.stats.reviewDue}</b><span>待复习</span></div>`;
  }

  const hall = document.getElementById('hall');
  if (hall && !hall.classList.contains('hidden')) wbRenderHall();
}

/* ========================================================================== *
 *  渲染
 * ========================================================================== */

function wbRender() {
  const body = document.getElementById('wbBody');
  if (!body || !WB.summary) return;
  if (WB.view === 'schedule') body.innerHTML = wbHtmlSchedule();
  else if (WB.view === 'exams') body.innerHTML = wbHtmlExams();
  else if (WB.view === 'grades') body.innerHTML = wbHtmlGrades();
  else if (WB.view === 'todos') body.innerHTML = wbHtmlTodos();
  else if (WB.view === 'knowledge') body.innerHTML = wbHtmlKnowledge();
  else if (WB.view === 'prompts') body.innerHTML = wbHtmlPrompts();
  else if (WB.view === 'usage') body.innerHTML = wbHtmlUsage();
  else if (WB.view === 'settings') body.innerHTML = wbHtmlSettings();
  else body.innerHTML = wbHtmlToday();
}

/* —— 今日安排 —— */
function wbStateTag(state) {
  const map = { live: ['live', '正在上课'], soon: ['soon', '即将开始'], done: ['done', '已结束'], future: ['', ''] };
  const [cls, label] = map[state] || ['', ''];
  return label ? `<span class="wb-state ${cls}">${label}</span>` : '';
}

function wbCourseRow(c) {
  const [start, end] = String(c.time || '').split('-');
  return `
    <div class="wb-course">
      <div class="wb-course-time">${wbEsc(start || '')}<small>${end ? `${wbEsc(end)} 结束` : ''}</small></div>
      <div class="wb-course-bar" style="--c:${wbEsc(c.color || '#4A5BF7')}"></div>
      <div class="wb-course-main">
        <b>${wbEsc(c.title)}</b>
        <span>${wbEsc(c.location || '地点待定')}${c.teacher ? ' · ' + wbEsc(c.teacher) : ''} · ${wbEsc(c.periodsLabel || '')}</span>
      </div>
      ${wbStateTag(c.state)}
    </div>`;
}

function wbTodoRow(t, opts = {}) {
  const showCheck = opts.check !== false;
  return `
    <div class="wb-todo">
      ${showCheck ? `<button class="wb-check ${t.done ? 'on' : ''}" title="${t.done ? '标记为未完成' : '标记完成'}"
        onclick="wbToggleTodo('${wbEsc(t.id)}', ${!t.done})">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-check"/></svg></button>` : ''}
      <div class="wb-todo-main">
        <b class="${t.done ? 'done' : ''}" style="cursor:pointer" onclick="wbEditTodo('${wbEsc(t.id)}')">${wbEsc(t.title)}</b>
        <div class="wb-todo-meta">
          <span class="wb-due ${t.overdue ? 'overdue' : t.dueToday ? 'today' : ''}">
            <svg class="ic" viewBox="0 0 24 24"><use href="#i-clock"/></svg>${wbEsc(t.dueLabel)}
          </span>
          ${t.course ? `<span class="wb-tag">${wbEsc(t.course)}</span>` : ''}
          ${t.priority === 'high' && !t.done ? '<i class="wb-prio" title="重要"></i>' : ''}
        </div>
      </div>
      <button class="wb-todo-del" title="删除" onclick="wbDeleteTodo('${wbEsc(t.id)}')">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-trash"/></svg>
      </button>
    </div>`;
}

function wbHtmlToday() {
  const s = WB.summary;
  const d = s.today;
  const openTodos = d.todos.filter((t) => !t.done);

  const courses = d.courses.length
    ? d.courses.map(wbCourseRow).join('')
    : '<div class="wb-empty"><b>今天没有课</b>可以安排自习，或者去看看这周的课表。</div>';

  const todos = openTodos.length
    ? openTodos.map((t) => wbTodoRow(t)).join('')
    : '<div class="wb-empty"><b>今天没有到期的待办</b>可以提前处理本周事项。</div>';

  const review = d.reviewDue.length
    ? d.reviewDue.map((e) => `
        <div class="wb-todo" style="cursor:pointer" onclick="wbEditKnowledge('${wbEsc(e.id)}')">
          <div class="wb-todo-main">
            <b>${wbEsc(e.title)}</b>
            <div class="wb-todo-meta">
              <span class="wb-tag">${wbEsc(e.category || '未分类')}</span>
              <span class="wb-due today"><svg class="ic" viewBox="0 0 24 24"><use href="#i-clock"/></svg>今天该复习</span>
            </div>
          </div>
        </div>`).join('')
    : '<div class="wb-empty"><b>今天没有到复习时间的知识点</b>新记的知识会按 1 / 3 / 7 / 15 天的节奏提醒。</div>';

  const weekText = s.weekLabel.replace(/^第\s*/, '').replace(/\s*周$/, '');

  return `
  <div class="wb-hero">
    <div class="wb-hero-date">${wbEsc(d.shortDate)}<span>${wbEsc(d.weekdayName)} · 第 ${d.week} 周</span></div>
    <div class="wb-hero-sub">${wbEsc(d.termName)}${d.inTerm ? '' : ' · 当前不在教学周'}</div>
    <div class="wb-hero-stats">
      <div class="wb-stat"><b>${d.courses.length}</b><span>今日课程</span></div>
      <div class="wb-stat"><b>${openTodos.length}</b><span>今日到期待办</span></div>
      <div class="wb-stat ${s.stats.reviewDue ? 'warn' : ''}"><b>${s.stats.reviewDue}</b><span>待复习</span></div>
      <div class="wb-stat"><b>${wbEsc(weekText)}</b><span>教学周</span></div>
    </div>
  </div>

  <div class="wb-grid">
    <div class="wb-card">
      <div class="wb-card-hd">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-cal"/></svg><b>今日课程</b>
        <button class="wb-link" onclick="wbSwitch('schedule')">周课表 <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg></button>
      </div>
      ${courses}
    </div>

    <div class="wb-card">
      <div class="wb-card-hd">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-todo"/></svg><b>今天到期</b>
        <button class="wb-link" onclick="wbSwitch('todos')">全部待办 <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg></button>
      </div>
      ${todos}
    </div>

    <div class="wb-card wide">
      <div class="wb-card-hd">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-note"/></svg><b>今日复习</b>
        <span class="wb-tag">${s.stats.reviewDue} 个到期</span>
        <button class="wb-link" style="margin-left:auto" onclick="wbQuizStart()">开始自测 <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg></button>
      </div>
      ${review}
    </div>

    <div class="wb-card wide">
      <div class="wb-card-hd">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg><b>今日日程 · 一键整理</b>
        <span class="wb-tag">结合课表与待办</span>
      </div>
      <div class="wb-plan">
        <div class="wb-plan-text" id="wbPlanText">${wbEsc(wbPlanText())}</div>
        <div class="wb-plan-side">
          <button class="wb-btn soft" onclick="wbCopyPlan()">复制</button>
          <button class="wb-btn" onclick="wbAskPlan()">问助理</button>
        </div>
      </div>
    </div>
  </div>`;
}

function wbPlanText() {
  const s = WB.summary;
  if (!s) return '';
  const d = s.today;
  const lines = [`${s.dateLabel} ${s.weekdayName} · ${s.weekLabel}`];
  if (d.courses.length) {
    lines.push('');
    lines.push('【课程】');
    d.courses.forEach((c) => {
      lines.push(`· ${c.time} ${c.title}（${c.location || '地点待定'}${c.teacher ? '，' + c.teacher : ''}）`);
    });
  } else {
    lines.push('今天没有课。');
  }
  const open = d.todos.filter((t) => !t.done);
  if (open.length) {
    lines.push('');
    lines.push('【要完成】');
    open.forEach((t) => lines.push(`· ${t.title} — ${t.dueLabel}${t.course ? `（${t.course}）` : ''}`));
  }
  if (s.stats.reviewDue) {
    lines.push('');
    lines.push(`【复习】有 ${s.stats.reviewDue} 个知识点到了复习时间，可以打开「知识库 → 开始自测」。`);
  }
  lines.push('');
  lines.push('建议先处理已逾期的事项，再用整块时间预习下一节课。');
  return lines.join('\n');
}

function wbCopyPlan() {
  const text = wbPlanText();
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => wbToast('今日计划已复制')).catch(() => wbToast('复制失败，请手动选择'));
  } else {
    wbToast('当前环境不支持自动复制');
  }
}
function wbAskPlan() { wbAsk('今天有什么安排'); }

/* —— 周课表 —— */
function wbHtmlSchedule() {
  const v = WB.week;
  if (!v) return '<div class="wb-card"><div class="wb-empty">正在加载课表…</div></div>';
  const periods = (WB.summary && WB.summary.term && WB.summary.term.periods) || [];
  const rows = periods.length || 12;
  let cells = '<div class="sc-corner" style="grid-column:1;grid-row:1">节次</div>';
  for (let wd = 1; wd <= 7; wd++) {
    const d = v.days[wd - 1];
    cells += `<div class="sc-day ${d.isToday ? 'today' : ''}" style="grid-column:${wd + 1};grid-row:1">
      ${wbEsc(d.name)}<small>${wbEsc(d.dateLabel)}</small></div>`;
  }
  for (let i = 0; i < rows; i++) {
    const p = periods[i] || { no: i + 1, start: '', end: '' };
    cells += `<div class="sc-time" style="grid-column:1;grid-row:${i + 2}"><b>${p.no}</b><small>${wbEsc(p.start || '')}</small></div>`;
    for (let wd = 1; wd <= 7; wd++) {
      const d = v.days[wd - 1];
      cells += `<div class="sc-cell ${d.isToday ? 'today' : ''}" style="grid-column:${wd + 1};grid-row:${i + 2}"></div>`;
    }
  }
  let blocks = '';
  for (const d of v.days) {
    for (const c of d.courses) {
      const start = Math.max(1, Math.min(rows, Math.min(...c.periods)));
      const end = Math.max(start, Math.min(rows, Math.max(...c.periods)));
      blocks += `<button class="sc-course" style="grid-column:${d.weekday + 1};grid-row:${start + 1}/span ${end - start + 1};--c:${wbEsc(c.color || '#4A5BF7')}"
        title="${wbEsc(c.title)} · ${wbEsc(c.periodsLabel)} · ${wbEsc(c.location || '')} · ${wbEsc(c.teacher || '')}"
        onclick="wbEditCourse('${wbEsc(c.id)}')">
        <b>${wbEsc(c.title)}</b>
        <span>${wbEsc(c.location || '')}</span>
        <i>${wbEsc(c.time || '')}</i>
      </button>`;
    }
  }

  const hint = v.count === 0
    ? `<div class="wb-warn" style="margin:0 0 13px">第 ${v.week} 周还没有课程。可以点右上角「导入课表」粘贴一份课表，或「＋ 添加课程」手动添加。</div>`
    : '';

  return `
  ${hint}
  <div class="wb-weekbar">
    <button class="wb-iconbtn" title="上一周" onclick="wbWeek(-1)"><svg class="ic" viewBox="0 0 24 24"><use href="#i-chevL"/></svg></button>
    <span class="wk-now">第 ${v.week} 周</span>
    <button class="wb-iconbtn" title="下一周" onclick="wbWeek(1)"><svg class="ic" viewBox="0 0 24 24"><use href="#i-chevR"/></svg></button>
    <button class="wb-btn" onclick="wbWeek(0)">回到本周</button>
    <span class="sp"></span>
    <span style="font-size:11px;color:var(--ink4)">${wbEsc(v.days[0].dateLabel)} – ${wbEsc(v.days[6].dateLabel)} · ${v.count} 节课</span>
    <button class="wb-btn soft" onclick="wbAddCourseOpen()">＋ 添加课程</button>
    <button class="wb-btn" onclick="wbDownloadIcs('schedule')">导出 ICS</button>
  </div>
  <div class="wb-sched-wrap">
    <div class="wb-sched" style="grid-template-rows:44px repeat(${rows},54px)">${cells}${blocks}</div>
  </div>`;
}

function wbWeek(delta) {
  const s = WB.summary;
  if (!s) return;
  if (delta === 0) WB.weekNo = s.week;
  else WB.weekNo = Math.max(1, Math.min(s.totalWeeks, (WB.weekNo || s.week) + delta));
  wbRefresh();
}

/* —— 待办 —— */
function wbHtmlTodos() {
  const t = WB.todos;
  if (!t) return '<div class="wb-card"><div class="wb-empty">正在加载待办…</div></div>';
  const groups = t.groups.length
    ? t.groups.map((g) => `
        <div class="wb-group">
          <div class="wb-group-h ${g.key === 'overdue' ? 'overdue' : ''}">${wbEsc(g.label)}<i>${g.items.length}</i></div>
          ${g.items.map((x) => wbTodoRow(x)).join('')}
        </div>`).join('')
    : `<div class="wb-card"><div class="wb-empty"><b>${WB.todoFilter === 'done' ? '还没有已完成的待办' : '没有待办，今天可以轻松一点'}</b>
        ${WB.todoFilter === 'done' ? '' : '在上面的输入框里说一句「周五下午三点前交实验报告」，我会自动识别时间。'}</div></div>`;

  return `
  <div class="wb-toolbar">
    <div class="wb-filter">
      <button class="${WB.todoFilter === 'open' ? 'on' : ''}" onclick="wbTodoFilter('open')">未完成 ${t.open}</button>
      <button class="${WB.todoFilter === 'done' ? 'on' : ''}" onclick="wbTodoFilter('done')">已完成 ${t.done}</button>
    </div>
    <span style="font-size:11px;color:var(--ink4)">一句话记待办，自动识别日期、时间与课程</span>
    <span style="flex:1"></span>
    <button class="wb-btn" onclick="wbDownloadIcs('todos')">导出 ICS</button>
  </div>

  <div class="wb-addbar">
    <svg class="ic" viewBox="0 0 24 24"><use href="#i-plus"/></svg>
    <input id="wbTodoInput" placeholder="例如：周五下午三点前交实验报告" onkeydown="if(event.key==='Enter')wbPreviewTodo()" />
    <button class="wb-btn primary" onclick="wbPreviewTodo()">识别并添加</button>
  </div>
  <div id="wbTodoPreview"></div>

  ${groups}`;
}

function wbTodoFilter(v) {
  WB.todoFilter = v;
  wbRefresh();
}

async function wbPreviewTodo() {
  const input = document.getElementById('wbTodoInput');
  const box = document.getElementById('wbTodoPreview');
  if (!input || !box) return;
  const text = input.value.trim();
  if (!text) return wbToast('先写一句待办内容');
  box.innerHTML = '<div class="wb-preview">正在识别时间…</div>';
  try {
    const p = await wbReq('/api/wb/todos/parse', { method: 'POST', body: JSON.stringify({ text }) });
    if (!p.dueAt) {
      box.innerHTML = `<div class="wb-preview">
        <span>没能识别出截止时间，请带上「明天 / 周五 / 12月5日」这样的日期</span>
        <span class="sp"></span>
        <button class="wb-btn" onclick="wbAddTodoOpen(null, decodeURIComponent('${encodeURIComponent(text)}'))">手动填写</button>
      </div>`;
      return;
    }
    WB.todoDraft = p;
    box.innerHTML = `<div class="wb-preview">
      <span>识别为 <b>${wbEsc(p.title)}</b></span>
      <span>·</span><span>${wbEsc(p.dueLabel)}</span>
      ${p.course ? `<span>·</span><span>${wbEsc(p.course)}</span>` : ''}
      <span class="sp"></span>
      <button class="wb-btn primary" onclick="wbConfirmTodo()">确认添加</button>
      <button class="wb-btn" onclick="wbAddTodoOpen(null, decodeURIComponent('${encodeURIComponent(text)}'))">修改</button>
    </div>`;
  } catch (e) {
    box.innerHTML = `<div class="wb-preview"><span>${wbEsc(e.message)}</span></div>`;
  }
}

async function wbConfirmTodo() {
  const p = WB.todoDraft;
  if (!p) return;
  try {
    await wbReq('/api/wb/todos', {
      method: 'POST',
      body: JSON.stringify({ title: p.title, dueAt: p.dueAt, course: p.course || '', priority: 'normal' })
    });
    WB.todoDraft = null;
    const box = document.getElementById('wbTodoPreview');
    if (box) box.innerHTML = '';
    const input = document.getElementById('wbTodoInput');
    if (input) input.value = '';
    wbToast('已加入待办');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbToggleTodo(id, done) {
  wbReq('/api/wb/todos/' + id, { method: 'PUT', body: JSON.stringify({ done }) })
    .then(() => { wbToast(done ? '已完成' : '已恢复'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

function wbDeleteTodo(id) {
  if (!confirm('删除这条待办？')) return;
  wbReq('/api/wb/todos/' + id, { method: 'DELETE' })
    .then(() => { wbToast('已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

function wbFindTodo(id) {
  if (!WB.todos) return null;
  for (const g of WB.todos.groups) {
    const hit = g.items.find((x) => x.id === id);
    if (hit) return hit;
  }
  return null;
}

/* —— 知识库 —— */
function wbKnowCards(entries) {
  if (!entries.length) {
    return `<div class="wb-card" style="grid-column:1/-1"><div class="wb-empty"><b>没有匹配的知识点</b>
      ${WB.search || WB.category ? '换个关键词或分类试试。' : '点右上角「＋ 记一个知识点」，或直接在对话里说「记个知识点：……，归到计算机网络」。'}</div></div>`;
  }
  return entries.map((e) => `
    <div class="wb-know-card">
      <div class="wb-know-top">
        <span class="wb-know-cat ${e.category ? '' : 'misc'}">${wbEsc(e.category || '未分类')}</span>
        <span class="wb-know-review ${e.dueReview ? 'due' : ''}">${e.dueReview ? '今日复习' : (e.nextReviewAt ? '下次 ' + wbEsc(e.nextReviewAt.slice(5).replace('-', '/')) : '')}</span>
      </div>
      <h4>${wbEsc(e.title)}</h4>
      <div class="wb-know-content" onclick="this.classList.toggle('open')">${wbEsc(e.content)}</div>
      <div class="wb-know-actions">
        <button onclick="wbQuizStartFrom('${wbEsc(e.id)}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-target"/></svg>自测</button>
        <button onclick="wbEditKnowledge('${wbEsc(e.id)}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-edit"/></svg>编辑</button>
        <span class="sp"></span>
        <button class="danger" onclick="wbDeleteKnowledge('${wbEsc(e.id)}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-trash"/></svg>删除</button>
      </div>
    </div>`).join('');
}

function wbHtmlKnowledge() {
  const k = WB.knowledge;
  if (!k) return '<div class="wb-card"><div class="wb-empty">正在加载知识点…</div></div>';
  const cats = ['', ...(k.categories || [])];
  const chips = cats.map((c) => `
    <button class="wb-chip ${WB.category === c ? 'on' : ''}" data-c="${wbEsc(c)}" onclick="wbCategory(this.dataset.c)">
      ${c ? wbEsc(c) : '全部'}</button>`).join('');

  return `
  <div class="wb-toolbar">
    <div class="wb-search">
      <svg class="ic" viewBox="0 0 24 24"><use href="#i-search"/></svg>
      <input id="wbKnowSearch" value="${wbEsc(WB.search)}" placeholder="搜索标题、正文或课程…" oninput="wbSearchInput(this.value)" />
    </div>
    <button class="wb-chip ${WB.category === '' ? 'on' : ''}" data-c="" onclick="wbCategory('')">全部</button>
    <span style="flex:1"></span>
    <span id="wbKnowCount" style="font-size:11px;color:var(--ink4);margin-right:4px">共 ${k.total} 条 · ${k.due} 条待复习</span>
    <button class="wb-btn" onclick="wbQuizStart()">开始自测</button>
    <button class="wb-btn primary" onclick="wbAddKnowledgeOpen()">＋ 记知识点</button>
  </div>
  <div class="wb-toolbar" style="margin-bottom:13px">${chips}</div>
  <div class="wb-know-grid" id="wbKnowGrid">${wbKnowCards(k.entries)}</div>`;
}

async function wbReloadKnowledge() {
  const grid = document.getElementById('wbKnowGrid');
  if (!grid) return;
  try {
    const k = await wbReq(`/api/wb/knowledge?q=${encodeURIComponent(WB.search)}&category=${encodeURIComponent(WB.category)}`);
    WB.knowledge = k;
    grid.innerHTML = wbKnowCards(k.entries);
    const count = document.getElementById('wbKnowCount');
    if (count) count.textContent = `共 ${k.total} 条 · ${k.due} 条待复习`;
  } catch (e) { wbToast(e.message); }
}

function wbSearchInput(v) {
  WB.search = v;
  clearTimeout(wbSearchTimer);
  wbSearchTimer = setTimeout(wbReloadKnowledge, 240);
}

function wbCategory(c) {
  WB.category = c;
  document.querySelectorAll('.wb-chip[data-c]').forEach((el) => {
    el.classList.toggle('on', el.dataset.c === c);
  });
  wbReloadKnowledge();
}

function wbDeleteKnowledge(id) {
  if (!confirm('删除这个知识点？')) return;
  wbReq('/api/wb/knowledge/' + id, { method: 'DELETE' })
    .then(() => { wbToast('已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

/* ========================================================================== *
 *  考试面板
 * ========================================================================== */

function wbExamCard(x) {
  const date = new Date(`${x.date}T00:00:00`);
  const day = wbPad(date.getDate());
  const month = `${date.getMonth() + 1}月`;
  let badge;
  if (x.past) badge = '<span class="ec-badge">已结束</span>';
  else if (x.daysLeft === 0) badge = '<span class="ec-badge hot">今天</span>';
  else if (x.daysLeft === 1) badge = '<span class="ec-badge hot">明天</span>';
  else if (x.daysLeft <= 7) badge = `<span class="ec-badge hot">还有 ${x.daysLeft} 天</span>`;
  else badge = `<span class="ec-badge">还有 ${x.daysLeft} 天</span>`;

  return `
    <div class="exam-card ${x.status}">
      <div class="ec-date"><b>${day}</b><span>${month}</span></div>
      <div class="ec-body">
        <div class="ec-top"><b>${wbEsc(x.course)}</b>${badge}</div>
        <div class="ec-meta">
          <span><svg class="ic" viewBox="0 0 24 24"><use href="#i-clock"/></svg>${wbEsc(x.timeLabel)}</span>
          ${x.location ? `<span><svg class="ic" viewBox="0 0 24 24"><use href="#i-pin"/></svg>${wbEsc(x.location)}</span>` : ''}
          ${x.seat ? `<span>座位 ${wbEsc(x.seat)}</span>` : ''}
          <span>${wbEsc(x.type)}</span>
        </div>
      </div>
      <div class="ec-actions">
        <button title="编辑" onclick="wbExamModal('${wbEsc(x.id)}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-edit"/></svg></button>
        <button class="danger" title="删除" onclick="wbDeleteExam('${wbEsc(x.id)}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-trash"/></svg></button>
      </div>
    </div>`;
}

function wbHtmlExams() {
  const e = WB.exams;
  if (!e) return '<div class="wb-card"><div class="wb-empty">正在加载考试安排…</div></div>';
  const next = e.next;
  const stats = `
    <div class="wb-stat-row">
      <div class="wb-mini c-brand"><span>待考</span><b>${e.upcoming.length}<small>场</small></b></div>
      <div class="wb-mini c-pink"><span>最近一场</span><b style="font-size:15px">${next ? wbEsc(next.course) : '—'}</b></div>
      <div class="wb-mini c-amber"><span>开考倒计时</span><b>${next ? (next.daysLeft === 0 ? 0 : next.daysLeft) : '—'}<small>${next ? '天' : ''}</small></b></div>
      <div class="wb-mini"><span>已结束</span><b>${e.past.length}<small>场</small></b></div>
    </div>`;

  const upcoming = e.upcoming.length
    ? e.upcoming.map(wbExamCard).join('')
    : `<div class="wb-card"><div class="wb-empty"><b>没有已登记的考试</b>点右上角「新建考试」添加考试时间、地点和座位，倒计时会自动计算。</div></div>`;
  const past = e.past.length
    ? `<div class="exam-section">已结束</div>${e.past.map(wbExamCard).join('')}`
    : '';

  return `${stats}<div class="exam-section">即将到来</div>${upcoming}${past}`;
}

function wbExamModal(id) {
  const e = id && WB.exams ? WB.exams.entries.find((x) => x.id === id) : null;
  const b = e || {
    course: '', date: wbYmd(new Date()), start: '09:00', end: '11:00',
    location: '', seat: '', type: '期末考试', note: ''
  };
  wbOpenModal(`
    ${wbModalHeader(e ? '编辑考试' : '新建考试', '时间、地点和座位都会进入倒计时')}
    <div class="wb-modal-body">
      <div class="wb-row2">
        <div class="wb-field"><label>课程</label>
          <input class="wb-input" id="wbE-course" value="${wbEsc(b.course)}" placeholder="如：数据结构" /></div>
        <div class="wb-field"><label>类型</label>
          <select class="wb-select" id="wbE-type">
            ${['期末考试', '期中考试', '补考', '其他'].map((t) => `<option ${b.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>
      </div>
      <div class="wb-row2">
        <div class="wb-field"><label>日期</label>
          <input class="wb-input" id="wbE-date" type="date" value="${wbEsc(b.date)}" /></div>
        <div class="wb-field"><label>座位号</label>
          <input class="wb-input" id="wbE-seat" value="${wbEsc(b.seat)}" placeholder="选填，如 12" /></div>
      </div>
      <div class="wb-row2">
        <div class="wb-field"><label>开始时间</label>
          <input class="wb-input" id="wbE-start" type="time" value="${wbEsc(b.start)}" /></div>
        <div class="wb-field"><label>结束时间</label>
          <input class="wb-input" id="wbE-end" type="time" value="${wbEsc(b.end)}" /></div>
      </div>
      <div class="wb-field"><label>地点</label>
        <input class="wb-input" id="wbE-loc" value="${wbEsc(b.location)}" placeholder="如：信息楼 A301" /></div>
      <div class="wb-field"><label>备注</label>
        <input class="wb-input" id="wbE-note" value="${wbEsc(b.note)}" placeholder="选填，如：闭卷 / 可带计算器" /></div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      ${e ? `<button class="wb-btn" style="color:#E5484D" onclick="wbDeleteExam('${wbEsc(e.id)}')">删除</button>` : ''}
      <button class="wb-btn primary" onclick="wbSaveExam(${e ? `'${wbEsc(e.id)}'` : 'null'})">保存</button>
    </div>`);
}

async function wbSaveExam(id) {
  const course = wbVal('wbE-course').trim();
  const date = wbVal('wbE-date');
  if (!course) return wbToast('请填写考试课程');
  if (!date) return wbToast('请选择考试日期');
  const payload = {
    course,
    date,
    start: wbVal('wbE-start') || '09:00',
    end: wbVal('wbE-end') || '11:00',
    location: wbVal('wbE-loc').trim(),
    seat: wbVal('wbE-seat').trim(),
    type: wbVal('wbE-type'),
    note: wbVal('wbE-note').trim()
  };
  try {
    await wbReq('/api/wb/exams' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(payload)
    });
    wbCloseModal();
    wbToast(id ? '考试已更新' : '考试已添加');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbDeleteExam(id) {
  if (!confirm('删除这场考试？')) return;
  wbReq('/api/wb/exams/' + id, { method: 'DELETE' })
    .then(() => { wbCloseModal(); wbToast('已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

/* ========================================================================== *
 *  成绩面板
 * ========================================================================== */

function wbHtmlGrades() {
  const g = WB.grades;
  if (!g) return '<div class="wb-card"><div class="wb-empty">正在加载成绩…</div></div>';
  const s = g.summary;
  const terms = ['', ...(g.terms || [])];
  const chips = terms.map((t) => `
    <button class="wb-chip ${WB.gradeTerm === t ? 'on' : ''}" data-term="${wbEsc(t)}" onclick="wbGradeTerm(this.dataset.term)">
      ${t ? wbEsc(t) : '全部学期'}</button>`).join('');

  const rows = g.entries.length
    ? g.entries.map((x) => `
      <div class="gt-row">
        <div class="course" title="${wbEsc(x.course)}">${wbEsc(x.course)}</div>
        <div class="num">${x.credit}</div>
        <div class="score ${x.score < 60 ? 'low' : x.score >= 90 ? 'high' : ''}">${x.score}</div>
        <div class="gpa">${x.gpa.toFixed(1)}</div>
        <div class="type">${wbEsc(x.type)}</div>
        <div class="act"><button title="编辑" onclick="wbGradeModal('${wbEsc(x.id)}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-edit"/></svg></button></div>
      </div>`).join('')
    : `<div class="wb-empty" style="padding:30px"><b>还没有成绩</b>点右上角「录入成绩」，或先把本学期课程成绩录进来，GPA 会自动计算。</div>`;

  return `
    <div class="wb-stat-row">
      <div class="wb-mini c-brand"><span>加权 GPA</span><b>${s.gpa != null ? s.gpa : '—'}<small>${s.gpa != null ? '/ 4.0' : ''}</small></b></div>
      <div class="wb-mini c-teal"><span>加权均分</span><b>${s.avgScore != null ? s.avgScore : '—'}<small>${s.avgScore != null ? '分' : ''}</small></b></div>
      <div class="wb-mini c-amber"><span>总学分</span><b>${s.credits}<small>分</small></b></div>
      <div class="wb-mini"><span>课程数</span><b>${s.count}<small>门</small></b></div>
    </div>
    <div class="wb-toolbar">
      <div class="grade-term">${chips}</div>
      <span class="sp"></span>
      <span class="wb-hint">百分制按 90 / 85 / 82 / 78 / 75 / 72 / 68 / 64 / 60 分段换算 4.0 绩点</span>
    </div>
    <div class="grade-table">
      <div class="gt-row head"><div>课程</div><div>学分</div><div>成绩</div><div>绩点</div><div>类型</div><div></div></div>
      ${rows}
    </div>`;
}

function wbGradeTerm(term) {
  WB.gradeTerm = term || '';
  document.querySelectorAll('.wb-chip[data-term]').forEach((el) => {
    el.classList.toggle('on', el.dataset.term === WB.gradeTerm);
  });
  wbRefresh();
}

function wbGradeModal(id) {
  const x = id && WB.grades ? WB.grades.entries.find((e) => e.id === id) : null;
  const termDefault = (WB.summary && WB.summary.term && WB.summary.term.name) || '';
  const b = x || { course: '', credit: 3, score: '', term: termDefault, type: '必修', note: '' };
  const termOptions = [...new Set([termDefault, ...((WB.grades && WB.grades.terms) || [])])].filter(Boolean);
  wbOpenModal(`
    ${wbModalHeader(x ? '编辑成绩' : '录入成绩', '保存后立即更新加权 GPA 与学分')}
    <div class="wb-modal-body">
      <div class="wb-field"><label>课程</label>
        <input class="wb-input" id="wbG-course" value="${wbEsc(b.course)}" placeholder="如：数据结构" /></div>
      <div class="wb-row3">
        <div class="wb-field"><label>学分</label>
          <input class="wb-input" id="wbG-credit" type="number" min="0.5" max="30" step="0.5" value="${b.credit}" /></div>
        <div class="wb-field"><label>成绩</label>
          <input class="wb-input" id="wbG-score" type="number" min="0" max="100" step="0.1" value="${wbEsc(b.score)}" /></div>
        <div class="wb-field"><label>类型</label>
          <select class="wb-select" id="wbG-type">
            ${['必修', '选修', '实践', '公选'].map((t) => `<option ${b.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select></div>
      </div>
      <div class="wb-field"><label>学期</label>
        <input class="wb-input" id="wbG-term" list="wbGradeTerms" value="${wbEsc(b.term)}" placeholder="如：2026-2027 学年第一学期" />
        <datalist id="wbGradeTerms">${termOptions.map((t) => `<option value="${wbEsc(t)}"></option>`).join('')}</datalist></div>
      <div class="wb-field"><label>备注</label>
        <input class="wb-input" id="wbG-note" value="${wbEsc(b.note)}" placeholder="选填" /></div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      ${x ? `<button class="wb-btn" style="color:#E5484D" onclick="wbDeleteGrade('${wbEsc(x.id)}')">删除</button>` : ''}
      <button class="wb-btn primary" onclick="wbSaveGrade(${x ? `'${wbEsc(x.id)}'` : 'null'})">保存</button>
    </div>`);
}

async function wbSaveGrade(id) {
  const course = wbVal('wbG-course').trim();
  if (!course) return wbToast('请填写课程名称');
  const credit = Number(wbVal('wbG-credit'));
  const score = Number(wbVal('wbG-score'));
  if (!Number.isFinite(credit) || credit <= 0) return wbToast('请填写有效学分');
  if (!Number.isFinite(score) || score < 0 || score > 100) return wbToast('成绩应在 0–100 之间');
  const payload = {
    course,
    credit,
    score,
    term: wbVal('wbG-term').trim(),
    type: wbVal('wbG-type'),
    note: wbVal('wbG-note').trim()
  };
  try {
    await wbReq('/api/wb/grades' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(payload)
    });
    wbCloseModal();
    wbToast(id ? '成绩已更新' : '成绩已录入');
    WB.gradeTerm = '';
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbDeleteGrade(id) {
  if (!confirm('删除这条成绩？')) return;
  wbReq('/api/wb/grades/' + id, { method: 'DELETE' })
    .then(() => { wbCloseModal(); wbToast('已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

/* ========================================================================== *
 *  提示词模板
 * ========================================================================== */

function wbHtmlPrompts() {
  const p = WB.prompts;
  if (!p) return '<div class="wb-card"><div class="wb-empty">正在加载提示词…</div></div>';
  if (!p.entries.length) {
    return `<div class="wb-card"><div class="wb-empty"><b>还没有提示词模板</b>点右上角「新建提示词」，把常问的问题存成模板，下次一键填入。</div></div>`;
  }
  return `
    <div class="wb-toolbar">
      <span class="wb-hint">共 ${p.total} 条 · 点「使用」会把内容填入对话框输入框，可再修改后发送</span>
    </div>
    <div class="prompt-grid">
      ${p.entries.map((x) => `
        <div class="prompt-card">
          <div class="pc-top">
            <span class="pc-cat">${wbEsc(x.category || '自定义')}</span>
            <b title="${wbEsc(x.title)}">${wbEsc(x.title)}</b>
          </div>
          <div class="pc-content">${wbEsc(x.content)}</div>
          <div class="pc-actions">
            <button class="primary" onclick="wbUsePrompt('${wbEsc(x.id)}')">
              <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg>使用
            </button>
            <button onclick="wbPromptModal('${wbEsc(x.id)}')">
              <svg class="ic" viewBox="0 0 24 24"><use href="#i-edit"/></svg>编辑
            </button>
            <span class="sp"></span>
            <button class="danger" onclick="wbDeletePrompt('${wbEsc(x.id)}')">
              <svg class="ic" viewBox="0 0 24 24"><use href="#i-trash"/></svg>删除
            </button>
          </div>
        </div>`).join('')}
    </div>`;
}

function wbPromptModal(id) {
  const x = id && WB.prompts ? WB.prompts.entries.find((p) => p.id === id) : null;
  const b = x || { title: '', category: '自定义', content: '' };
  const cats = [...new Set([...(WB.prompts ? WB.prompts.categories : []), '学习安排', '复习', '校园事务', '自定义'])];
  wbOpenModal(`
    ${wbModalHeader(x ? '编辑提示词' : '新建提示词', '把常用的问法存下来，下次一键填入')}
    <div class="wb-modal-body">
      <div class="wb-row2">
        <div class="wb-field"><label>名称</label>
          <input class="wb-input" id="wbP-title" value="${wbEsc(b.title)}" placeholder="如：查这周课表" /></div>
        <div class="wb-field"><label>分类</label>
          <input class="wb-input" id="wbP-cat" list="wbPromptCats" value="${wbEsc(b.category)}" />
          <datalist id="wbPromptCats">${cats.map((c) => `<option value="${wbEsc(c)}"></option>`).join('')}</datalist></div>
      </div>
      <div class="wb-field"><label>提示词内容 <span class="hint">可以用 {时间} {课程} 这类占位符</span></label>
        <textarea class="wb-textarea" id="wbP-content" style="min-height:150px" placeholder="例如：帮我复习{课程}的知识点，先用问题考我，再给答案。">${wbEsc(b.content)}</textarea></div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      ${x ? `<button class="wb-btn" style="color:#E5484D" onclick="wbDeletePrompt('${wbEsc(x.id)}')">删除</button>` : ''}
      <button class="wb-btn primary" onclick="wbSavePrompt(${x ? `'${wbEsc(x.id)}'` : 'null'})">保存</button>
    </div>`);
}

async function wbSavePrompt(id) {
  const title = wbVal('wbP-title').trim();
  const content = wbVal('wbP-content').trim();
  if (!title) return wbToast('请填写提示词名称');
  if (!content) return wbToast('请填写提示词内容');
  try {
    await wbReq('/api/wb/prompts' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify({ title, content, category: wbVal('wbP-cat').trim() || '自定义' })
    });
    wbCloseModal();
    wbToast(id ? '提示词已更新' : '提示词已保存');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbDeletePrompt(id) {
  if (!confirm('删除这条提示词？')) return;
  wbReq('/api/wb/prompts/' + id, { method: 'DELETE' })
    .then(() => { wbCloseModal(); wbToast('已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

function wbUsePrompt(id) {
  const x = WB.prompts ? WB.prompts.entries.find((p) => p.id === id) : null;
  if (!x) return wbToast('提示词不存在');
  wbCloseModal();
  closeWorkbench();
  const thread = document.getElementById('thread');
  const useComposer = thread && !thread.classList.contains('hidden');
  const input = document.getElementById(wbEsc(useComposer ? 'composerInput' : 'biginput'));
  if (input) {
    input.value = x.content;
    input.focus();
    try { input.setSelectionRange(input.value.length, input.value.length); } catch (_) {}
  }
  wbToast('提示词已填入输入框');
}

/* ========================================================================== *
 *  用量统计
 * ========================================================================== */

function wbHtmlUsage() {
  const u = WB.usage;
  if (!u) return '<div class="wb-card"><div class="wb-empty">正在统计…</div></div>';
  const today = new Date();
  const todayStr = wbYmd(today);
  const maxCount = u.max || 1;

  const bars = u.days.map((d, i) => `
    <div class="uc-col ${d.date === todayStr ? 'today' : ''}" title="${wbEsc(d.date)} · ${d.count} 次提问">
      <span class="v">${d.count || ''}</span>
      <div class="bar" style="height:${Math.max(3, Math.round((d.count / maxCount) * 104))}px"></div>
    </div>`).join('');
  const labels = u.days.map((d, i) => `<span>${i % 2 === 0 || i === u.days.length - 1 ? wbEsc(d.label) : ''}</span>`).join('');

  const tools = u.tools.length
    ? u.tools.map((t) => `
      <div class="tool-bar">
        <div class="tb-h"><b>${wbEsc(t.label)}</b><span>${t.count} 次 · ${t.pct}%</span></div>
        <div class="tb-track"><div class="tb-fill" style="width:${t.pct}%"></div></div>
      </div>`).join('')
    : '<div class="wb-empty">还没有记录到提问</div>';

  const topq = u.topQuestions.length
    ? u.topQuestions.map((q, i) => `
      <div class="topq"><i>${i + 1}</i><span title="${wbEsc(q.question)}">${wbEsc(q.question)}</span><b>${q.count}</b></div>`).join('')
    : '<div class="wb-empty">还没有高频问题</div>';

  return `
    <div class="wb-stat-row">
      <div class="wb-mini c-brand"><span>今日提问</span><b>${u.totals.today}<small>次</small></b></div>
      <div class="wb-mini c-teal"><span>最近 7 天</span><b>${u.totals.week}<small>次</small></b></div>
      <div class="wb-mini c-amber"><span>累计提问</span><b>${u.totals.all}<small>次</small></b></div>
      <div class="wb-mini"><span>有效命中</span><b>${u.hitRate}<small>%</small></b></div>
    </div>
    <div class="usage-chart">
      <div class="wb-card-hd" style="margin-bottom:8px">
        <svg class="ic" viewBox="0 0 24 24"><use href="#i-chart"/></svg><b>最近 14 天提问</b>
        <span class="wb-tag">含对话里触发的课表 / 待办 / 知识点等</span>
      </div>
      <div class="uc-bars">${bars}</div>
      <div class="uc-labels">${labels}</div>
    </div>
    <div class="usage-split">
      <div class="wb-card">
        <div class="wb-card-hd"><svg class="ic" viewBox="0 0 24 24"><use href="#i-target"/></svg><b>功能使用分布</b></div>
        ${tools}
      </div>
      <div class="wb-card">
        <div class="wb-card-hd"><svg class="ic" viewBox="0 0 24 24"><use href="#i-chat"/></svg><b>高频问题</b></div>
        ${topq}
      </div>
    </div>
    <div class="wb-hint" style="margin-top:10px">统计只记录本机提问的类别与次数，不保存对话内容到外部服务。</div>`;
}

/* ========================================================================== *
 *  设置
 * ========================================================================== */

function wbHtmlSettings() {
  const s = WB.summary;
  if (!s) return '<div class="wb-card"><div class="wb-empty">正在加载设置…</div></div>';
  const notify = (window.Notification && Notification.permission) || 'default';
  const notifyLabel = notify === 'granted' ? '已开启' : notify === 'denied' ? '已被系统拒绝' : '未开启';

  const ai = WB.ai || {
    provider: 'custom', baseUrl: '', model: '', enabled: false, hasKey: false, keyHint: '',
    providers: [{ id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' }]
  };
  const aiProviders = (ai.providers && ai.providers.length)
    ? ai.providers
    : [{ id: 'custom', label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' }];
  const providerOptions = aiProviders.map((p) =>
    `<option value="${wbEsc(p.id)}" data-base="${wbEsc(p.baseUrl || '')}" data-model="${wbEsc(p.model || '')}" ${ai.provider === p.id ? 'selected' : ''}>${wbEsc(p.label)}</option>`).join('');
  const aiBadge = ai.enabled && ai.hasKey
    ? `<span class="ai-badge ok">已启用</span><span class="ai-status-text">${wbEsc(ai.model)}</span>`
    : ai.hasKey
      ? '<span class="ai-badge">已保存，未启用</span><span class="ai-status-text">勾选下方「启用 AI 回答」并保存后生效</span>'
      : '<span class="ai-badge off">未配置</span><span class="ai-status-text">填写服务地址、模型与 Key 后启用</span>';
  const keyPlaceholder = ai.hasKey
    ? `已保存（${wbEsc(ai.keyHint || '****')}），留空不修改`
    : '粘贴 API Key，例如 sk-...';

  return `
    <div class="settings-grid">
      <div class="settings-card wide ai-card">
        <h4><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg>AI 模型</h4>
        <div class="desc">接入 OpenAI 兼容接口后，问答会先在本机检索《学生手册》条款与工作台数据，再交给模型组织答案；页码只允许引用检索到的条款。关闭开关则继续使用原来的本地检索。</div>
        <div class="ai-status-row">${aiBadge}</div>
        <div class="wb-row2">
          <div class="wb-field"><label>供应商</label>
            <select class="wb-select" id="aiProvider" onchange="wbAiProviderChange()">${providerOptions}</select></div>
          <div class="wb-field"><label>模型</label>
            <input class="wb-input" id="aiModel" value="${wbEsc(ai.model)}" placeholder="如 deepseek-chat / qwen-plus" /></div>
        </div>
        <div class="wb-field"><label>服务地址 <span class="hint">OpenAI 兼容的 base URL，会自动补 /chat/completions</span></label>
          <input class="wb-input" id="aiBase" value="${wbEsc(ai.baseUrl)}" placeholder="https://api.deepseek.com" /></div>
        <div class="wb-field"><label>API Key <span class="hint">加密保存在本机，不会回传给前端</span></label>
          <input class="wb-input" id="aiKey" type="password" autocomplete="new-password" placeholder="${keyPlaceholder}" /></div>
        <label class="wb-inline" style="margin-top:4px">
          <input type="checkbox" id="aiEnabled" ${ai.enabled ? 'checked' : ''} /> 启用 AI 回答（关闭后只用本地手册检索）
        </label>
        <div class="settings-actions" style="margin-top:12px">
          <button class="wb-btn primary" onclick="wbSaveAi()">保存 AI 设置</button>
          <button class="wb-btn" onclick="wbTestAi()">测试连接</button>
          ${ai.hasKey ? '<button class="wb-btn" style="color:#B42318" onclick="wbClearAi()">清除配置</button>' : ''}
        </div>
        <div id="aiTestResult"></div>
        <div class="settings-note">启用后，提问内容、检索到的相关手册条款，以及今日课程 / 待办等上下文会发送到你配置的模型服务；Key 只在本机加密保存。</div>
      </div>

      <div class="settings-card">
        <h4><svg class="ic" viewBox="0 0 24 24"><use href="#i-cal"/></svg>学期与周次</h4>
        <div class="desc">开学日期用来计算当前教学周；改成第 1 周周一即可。</div>
        <div class="wb-field"><label>学期名称</label>
          <input class="wb-input" id="wbS-name" value="${wbEsc(s.term.name)}" /></div>
        <div class="wb-row2">
          <div class="wb-field"><label>第 1 周周一</label>
            <input class="wb-input" id="wbS-date" type="date" value="${wbEsc(s.term.startDate)}" /></div>
          <div class="wb-field"><label>总周数</label>
            <input class="wb-input" id="wbS-weeks" type="number" min="1" max="30" value="${s.term.weeks}" /></div>
        </div>
        <button class="wb-btn primary" onclick="wbSaveSettings()">保存学期设置</button>
      </div>

      <div class="settings-card">
        <h4><svg class="ic" viewBox="0 0 24 24"><use href="#i-bell"/></svg>到期提醒</h4>
        <div class="desc">程序运行时每 60 秒检查一次 30 分钟内到期的待办，在页面内提示；授权后同时发系统通知。</div>
        <div class="settings-row"><span>系统通知</span><span class="sp"></span><b>${notifyLabel}</b></div>
        <div class="settings-row"><span>当前待办</span><span class="sp"></span><b>${s.stats.todosOpen} 项未完成</b></div>
        <div class="settings-actions" style="margin-top:10px">
          <button class="wb-btn" onclick="wbAskNotify()">开启到期通知</button>
          <button class="wb-btn" onclick="wbStartReminders();wbToast('提醒检查已启动')">立即检查</button>
        </div>
      </div>

      <div class="settings-card wide">
        <h4><svg class="ic" viewBox="0 0 24 24"><use href="#i-layers"/></svg>本地数据</h4>
        <div class="desc">课表、待办、知识点、考试、成绩都存在 data/workbench.json，只在本机；换电脑可先导出 JSON。</div>
        <div class="settings-actions">
          <button class="wb-btn" onclick="wbExportJson()">导出全部数据</button>
          <button class="wb-btn" onclick="wbDownloadIcs('schedule')">导出课表 ICS</button>
          <button class="wb-btn" onclick="wbDownloadIcs('exams')">导出考试 ICS</button>
          <button class="wb-btn" onclick="wbDownloadIcs('todos')">导出待办 ICS</button>
          <button class="wb-btn" style="color:#B42318" onclick="wbClearLearning()">清空学习数据</button>
          <button class="wb-btn" style="color:#B42318" onclick="wbResetDemo()">重置演示数据</button>
        </div>
        <div class="settings-note">「清空学习数据」会删除课表、待办、知识点、考试、成绩与用量记录，保留学期和提示词模板。</div>
      </div>

      <div class="settings-card wide">
        <h4><svg class="ic" viewBox="0 0 24 24"><use href="#i-layers"/></svg>数据库与账号</h4>
        <div class="desc">用户与问答历史仍在原有数据库中，学习数据不走数据库；当前连接状态见「数据库连接」页。</div>
        <div class="settings-actions">
          <a class="wb-btn" href="/db-settings.html" target="_blank" rel="noopener">数据库连接</a>
          <button class="wb-btn" onclick="wbAbout()">使用说明</button>
        </div>
      </div>
    </div>`;
}

function wbAiProviderChange() {
  const sel = document.getElementById('aiProvider');
  if (!sel) return;
  const opt = sel.options[sel.selectedIndex];
  if (!opt) return;
  const base = opt.dataset.base || '';
  const model = opt.dataset.model || '';
  const baseEl = document.getElementById('aiBase');
  const modelEl = document.getElementById('aiModel');
  if (baseEl && base) baseEl.value = base;
  if (modelEl && model) modelEl.value = model;
}

async function wbSaveAi() {
  const provider = wbVal('aiProvider') || 'custom';
  const baseUrl = wbVal('aiBase').trim();
  const model = wbVal('aiModel').trim();
  const apiKey = wbVal('aiKey').trim();
  const enabledEl = document.getElementById('aiEnabled');
  const enabled = Boolean(enabledEl && enabledEl.checked);
  if (!baseUrl) return wbToast('请填写模型服务地址');
  if (!model) return wbToast('请填写模型名称');
  if (enabled && !apiKey && !(WB.ai && WB.ai.hasKey)) return wbToast('启用 AI 回答前请先填写 API Key');
  const payload = { provider, baseUrl, model, enabled };
  if (apiKey) payload.apiKey = apiKey;
  try {
    const r = await wbReq('/api/ai/config', { method: 'PUT', body: JSON.stringify(payload) });
    WB.ai = r.config;
    wbToast(enabled ? 'AI 设置已保存并启用' : '已保存，但未启用：勾选「启用 AI 回答」后再保存一次');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

async function wbTestAi() {
  const box = document.getElementById('aiTestResult');
  if (!box) return;
  box.innerHTML = '<div class="ai-test pending">正在连接模型服务…</div>';
  try {
    const r = await wbReq('/api/ai/test', {
      method: 'POST',
      body: JSON.stringify({
        provider: wbVal('aiProvider') || 'custom',
        baseUrl: wbVal('aiBase').trim(),
        model: wbVal('aiModel').trim(),
        apiKey: wbVal('aiKey').trim()
      })
    });
    if (r.ok) {
      const cb = document.getElementById('aiEnabled');
      if (cb && !cb.checked) cb.checked = true;
      box.innerHTML = `<div class="ai-test ok">连接成功 · ${r.latency}ms · ${wbEsc(r.model || '')}${r.reply ? ` · 回复：${wbEsc(r.reply)}` : ''}。已自动勾选「启用 AI 回答」，点「保存 AI 设置」后生效。</div>`;
    } else {
      box.innerHTML = `<div class="ai-test err">连接失败：${wbEsc(r.error || '未知错误')}</div>`;
    }
  } catch (e) {
    box.innerHTML = `<div class="ai-test err">连接失败：${wbEsc(e.message)}</div>`;
  }
}

async function wbClearAi() {
  if (!confirm('清除本机保存的 AI 模型配置和 API Key？')) return;
  try {
    await wbReq('/api/ai/config', { method: 'DELETE' });
    WB.ai = null;
    wbToast('AI 配置已清除');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbExportJson() {
  const token = localStorage.getItem('xw_token') || '';
  fetch('/api/wb/export/json', { headers: token ? { Authorization: 'Bearer ' + token } : {} })
    .then(async (res) => {
      if (!res.ok) throw new Error('导出失败 ' + res.status);
      const blob = await res.blob();
      const cd = res.headers.get('content-disposition') || '';
      const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
      const filename = m ? decodeURIComponent(m[1]) : '晓问校园-学习数据.json';
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      wbToast('已导出 ' + filename);
    })
    .catch((e) => wbToast(e.message));
}

async function wbClearLearning() {
  if (!confirm('会清空课表、待办、知识点、考试、成绩与用量记录，保留学期设置和提示词。继续？')) return;
  try {
    await wbReq('/api/wb/clear', { method: 'POST', body: '{}' });
    WB.weekNo = 0;
    wbToast('学习数据已清空');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

/* ========================================================================== *
 *  弹窗基础设施
 * ========================================================================== */

function wbOpenModal(html, opts = {}) {
  const host = document.getElementById('wbModalHost');
  if (!host) return;
  host.innerHTML = `<div class="wb-modal-bg" onclick="wbCloseModal()"></div>
    <div class="wb-modal ${opts.wide ? 'wide' : ''}">${html}</div>`;
  host.classList.remove('hidden');
}

function wbCloseModal() {
  const host = document.getElementById('wbModalHost');
  if (!host) return;
  host.classList.add('hidden');
  host.innerHTML = '';
}

function wbModalHeader(title, sub) {
  return `<div class="wb-modal-hd">
    <div><b>${wbEsc(title)}</b><span>${wbEsc(sub || '')}</span></div>
    <button class="wb-iconbtn" onclick="wbCloseModal()"><svg class="ic" viewBox="0 0 24 24"><use href="#i-x"/></svg></button>
  </div>`;
}

/* —— 课程编辑 —— */
function wbWeekOptions(selected) {
  const names = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  return names.slice(1).map((n, i) =>
    `<option value="${i + 1}" ${Number(selected) === i + 1 ? 'selected' : ''}>${n}</option>`).join('');
}

function wbGradeOptions(selected) {
  let out = '';
  for (let p = 1; p <= 12; p++) {
    out += `<option value="${p}" ${Number(selected) === p ? 'selected' : ''}>第 ${p} 节</option>`;
  }
  return out;
}

function wbAddCourseOpen() { wbCourseModal(null); }
function wbEditCourse(id) { wbCourseModal(id); }

function wbCourseModal(id) {
  const c = id ? (WB.courses || []).find((x) => x.id === id) : null;
  const b = c || { title: '', weekday: 1, periods: [1, 2], weeks: '1-16', location: '', teacher: '', note: '' };
  const start = Math.min(...b.periods);
  const end = Math.max(...b.periods);

  wbOpenModal(`
    ${wbModalHeader(c ? '编辑课程' : '添加课程', '保存后会同时出现在周课表与今日安排')}
    <div class="wb-modal-body">
      <div class="wb-field"><label>课程名</label>
        <input class="wb-input" id="wbC-t" value="${wbEsc(b.title)}" placeholder="如：数据结构" /></div>
      <div class="wb-row2">
        <div class="wb-field"><label>星期</label>
          <select class="wb-select" id="wbC-w">${wbWeekOptions(b.weekday)}</select></div>
        <div class="wb-field"><label>周次 <span class="hint">1-16 / 1-8,11-16 / 1-16(单)</span></label>
          <input class="wb-input" id="wbC-k" value="${wbEsc(b.weeks)}" /></div>
      </div>
      <div class="wb-row2">
        <div class="wb-field"><label>开始节次</label>
          <select class="wb-select" id="wbC-s">${wbGradeOptions(start)}</select></div>
        <div class="wb-field"><label>结束节次</label>
          <select class="wb-select" id="wbC-e">${wbGradeOptions(end)}</select></div>
      </div>
      <div class="wb-row2">
        <div class="wb-field"><label>地点</label>
          <input class="wb-input" id="wbC-l" value="${wbEsc(b.location)}" placeholder="如：信息楼 A305" /></div>
        <div class="wb-field"><label>教师</label>
          <input class="wb-input" id="wbC-r" value="${wbEsc(b.teacher)}" placeholder="选填" /></div>
      </div>
      <div class="wb-field"><label>备注</label>
        <input class="wb-input" id="wbC-n" value="${wbEsc(b.note)}" placeholder="选填，如：单周实验课" /></div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      ${c ? `<button class="wb-btn" style="color:#E5484D" onclick="wbDeleteCourse('${wbEsc(c.id)}')">删除课程</button>` : ''}
      <button class="wb-btn primary" onclick="wbSaveCourse(${c ? `'${wbEsc(c.id)}'` : 'null'})">保存</button>
    </div>`);
}

async function wbSaveCourse(id) {
  const title = wbVal('wbC-t').trim();
  if (!title) return wbToast('请填写课程名');
  let start = Number(wbVal('wbC-s')) || 1;
  let end = Number(wbVal('wbC-e')) || start;
  if (end < start) { const t = start; start = end; end = t; }
  const periods = [];
  for (let p = start; p <= end; p++) periods.push(p);
  const payload = {
    title,
    weekday: Number(wbVal('wbC-w')),
    periods,
    weeks: wbVal('wbC-k').trim() || '1-16',
    location: wbVal('wbC-l').trim(),
    teacher: wbVal('wbC-r').trim(),
    note: wbVal('wbC-n').trim()
  };
  try {
    await wbReq('/api/wb/schedule/course' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify({ course: payload })
    });
    wbCloseModal();
    wbToast(id ? '课程已更新' : '课程已添加');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbDeleteCourse(id) {
  if (!confirm('删除这门课程？')) return;
  wbReq('/api/wb/schedule/course/' + id, { method: 'DELETE' })
    .then(() => { wbCloseModal(); wbToast('课程已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

/* —— 待办编辑 —— */
function wbAddTodoOpen(id, prefillText) {
  if (prefillText) {
    wbReq('/api/wb/todos/parse', { method: 'POST', body: JSON.stringify({ text: prefillText }) })
      .then((p) => wbTodoModal(null, p))
      .catch(() => wbTodoModal(null, { title: prefillText }));
    return;
  }
  wbTodoModal(id, null);
}

function wbTodoModal(id, preset) {
  const t = id ? wbFindTodo(id) : null;
  const now = new Date();
  let date = wbYmd(t ? new Date(t.dueAt) : now);
  let time = t ? t.time : '23:59';
  if (!t && preset && preset.dueAt) {
    date = preset.dueAt.slice(0, 10);
    time = preset.dueAt.slice(11, 16);
  } else if (!t && !preset) {
    const tomorrow = new Date(now.getTime() + 86400000);
    date = wbYmd(tomorrow);
    time = '23:59';
  }
  const title = t ? t.title : (preset && preset.title) || '';
  const course = t ? t.course : (preset && preset.course) || '';
  const courseOptions = ['', ...(WB.courses || []).map((c) => c.title)];
  const courseSelect = courseOptions.map((c) =>
    `<option value="${wbEsc(c)}" ${c === course ? 'selected' : ''}>${c ? wbEsc(c) : '不关联课程'}</option>`).join('');

  wbOpenModal(`
    ${wbModalHeader(t ? '编辑待办' : '新建待办', '截止时间到了会在这里提醒你')}
    <div class="wb-modal-body">
      <div class="wb-field"><label>待办内容</label>
        <input class="wb-input" id="wbT-t" value="${wbEsc(title)}" placeholder="如：交实验报告" /></div>
      <div class="wb-row2">
        <div class="wb-field"><label>日期</label>
          <input class="wb-input" id="wbT-d" type="date" value="${wbEsc(date)}" /></div>
        <div class="wb-field"><label>时间</label>
          <input class="wb-input" id="wbT-m" type="time" value="${wbEsc(time)}" /></div>
      </div>
      <div class="wb-row2">
        <div class="wb-field"><label>关联课程</label>
          <select class="wb-select" id="wbT-c">${courseSelect}</select></div>
        <div class="wb-field"><label>优先级</label>
          <select class="wb-select" id="wbT-p">
            <option value="normal" ${t && t.priority === 'high' ? '' : 'selected'}>普通</option>
            <option value="high" ${t && t.priority === 'high' ? 'selected' : ''}>重要</option>
          </select></div>
      </div>
      <div class="wb-field"><label>备注</label>
        <textarea class="wb-textarea" id="wbT-n" style="min-height:70px" placeholder="选填">${wbEsc(t ? t.note : '')}</textarea></div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      ${t ? `<button class="wb-btn" style="color:#E5484D" onclick="wbDeleteTodoFromModal('${wbEsc(t.id)}')">删除</button>` : ''}
      <button class="wb-btn primary" onclick="wbSaveTodo(${t ? `'${wbEsc(t.id)}'` : 'null'})">保存</button>
    </div>`);
}

function wbEditTodo(id) {
  if (!wbFindTodo(id)) return wbToast('请刷新后重试');
  wbTodoModal(id, null);
}

async function wbSaveTodo(id) {
  const title = wbVal('wbT-t').trim();
  if (!title) return wbToast('请填写待办内容');
  const date = wbVal('wbT-d');
  const time = wbVal('wbT-m') || '23:59';
  const payload = {
    title,
    dueAt: `${date}T${time}`,
    course: wbVal('wbT-c'),
    priority: wbVal('wbT-p'),
    note: wbVal('wbT-n')
  };
  try {
    await wbReq('/api/wb/todos' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(payload)
    });
    wbCloseModal();
    wbToast(id ? '待办已更新' : '待办已添加');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbDeleteTodoFromModal(id) {
  if (!confirm('删除这条待办？')) return;
  wbReq('/api/wb/todos/' + id, { method: 'DELETE' })
    .then(() => { wbCloseModal(); wbToast('已删除'); wbRefresh(); })
    .catch((e) => wbToast(e.message));
}

/* —— 知识点编辑 —— */
function wbAddKnowledgeOpen() {
  wbOpenModal(`
    ${wbModalHeader('记一个知识点', '标题一句话，正文写清概念、步骤或易错点')}
    <div class="wb-modal-body">
      <div class="wb-field"><label>标题</label>
        <input class="wb-input" id="wbK-t" placeholder="如：TCP 三次握手为什么不是两次" /></div>
      <div class="wb-field"><label>归属课程 / 分类 <span class="hint">选填，不填会按正文自动归类</span></label>
        <input class="wb-input" id="wbK-c" list="wbKnowCats" placeholder="如：计算机网络" />
        <datalist id="wbKnowCats">
          ${(WB.knowledge ? WB.knowledge.categories : []).map((c) => `<option value="${wbEsc(c)}"></option>`).join('')}
          ${(WB.courses || []).map((c) => `<option value="${wbEsc(c.title)}"></option>`).join('')}
        </datalist>
      </div>
      <div class="wb-field"><label>正文</label>
        <textarea class="wb-textarea" id="wbK-b" style="min-height:150px" placeholder="用自己的话写清楚，复习时只看正文也能想起来。"></textarea></div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      <button class="wb-btn primary" onclick="wbSaveKnowledge(null)">保存</button>
    </div>`);
}

function wbEditKnowledge(id) {
  const e = WB.knowledge ? WB.knowledge.entries.find((x) => x.id === id) : null;
  if (!e) return wbToast('请刷新后重试');
  wbOpenModal(`
    ${wbModalHeader('编辑知识点', '同名知识点会自动合并为最新表述')}
    <div class="wb-modal-body">
      <div class="wb-field"><label>标题</label>
        <input class="wb-input" id="wbK-t" value="${wbEsc(e.title)}" /></div>
      <div class="wb-field"><label>归属课程 / 分类</label>
        <input class="wb-input" id="wbK-c" value="${wbEsc(e.category)}" list="wbKnowCats" />
        <datalist id="wbKnowCats">
          ${(WB.knowledge ? WB.knowledge.categories : []).map((c) => `<option value="${wbEsc(c)}"></option>`).join('')}
          ${(WB.courses || []).map((c) => `<option value="${wbEsc(c.title)}"></option>`).join('')}
        </datalist>
      </div>
      <div class="wb-field"><label>正文</label>
        <textarea class="wb-textarea" id="wbK-b" style="min-height:170px">${wbEsc(e.content)}</textarea></div>
      <div class="wb-warn" style="color:#087F72;background:var(--teal-soft)">已复习 ${e.reviews} 次 · ${e.nextReviewAt ? '下次复习 ' + wbEsc(e.nextReviewAt) : '尚未安排复习'}</div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <span class="sp"></span>
      <button class="wb-btn" onclick="wbQuizStartFrom('${wbEsc(e.id)}')">自测一下</button>
      <button class="wb-btn primary" onclick="wbSaveKnowledge('${wbEsc(e.id)}')">保存</button>
    </div>`);
}

async function wbSaveKnowledge(id) {
  const title = wbVal('wbK-t').trim();
  const content = wbVal('wbK-b').trim();
  if (!title) return wbToast('请填写标题');
  if (!content) return wbToast('请填写正文');
  const payload = { title, content, subject: wbVal('wbK-c').trim() };
  try {
    await wbReq('/api/wb/knowledge' + (id ? '/' + id : ''), {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(payload)
    });
    wbCloseModal();
    wbToast(id ? '知识点已更新' : '已记入知识库');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

/* —— 知识点自测 —— */
async function wbQuizStart() {
  if (!WB.knowledge) {
    try {
      WB.knowledge = await wbReq('/api/wb/knowledge');
    } catch (e) { return wbToast(e.message); }
  }
  const list = WB.knowledge ? WB.knowledge.entries.slice() : [];
  const due = list.filter((e) => e.dueReview);
  const picked = (due.length ? due : list).slice(0, 10);
  if (!picked.length) return wbToast('还没有知识点，先记一个吧');
  WB.quiz = { list: picked, idx: 0, revealed: false, graded: 0 };
  wbRenderQuiz();
}

function wbQuizStartFrom(id) {
  const e = WB.knowledge ? WB.knowledge.entries.find((x) => x.id === id) : null;
  if (!e) return wbToast('请刷新后重试');
  WB.quiz = { list: [e], idx: 0, revealed: false, graded: 0 };
  wbRenderQuiz();
}

function wbRenderQuiz() {
  const q = WB.quiz;
  if (!q || !q.list.length) return;
  if (q.idx >= q.list.length) {
    wbOpenModal(`
      ${wbModalHeader('这一轮复习完成', '按遗忘曲线安排了下一次复习')}
      <div class="wb-modal-body">
        <div class="wb-quiz">
          <div class="wb-quiz-card">
            <div class="q-title">复习了 ${q.list.length} 个知识点</div>
            <div style="font-size:12.5px;color:var(--ink3);line-height:1.9">不熟的内容 1 天后再来，一般的内容按 3 / 7 / 15 天推进。每天打开工作台就能看到该复习什么。</div>
          </div>
        </div>
      </div>
      <div class="wb-modal-ft"><button class="wb-btn" onclick="wbCloseModal()">完成</button><span class="sp"></span>
        <button class="wb-btn primary" onclick="wbQuizStart()">再来一轮</button></div>`);
    return;
  }
  const e = q.list[q.idx];
  const pct = Math.round(((q.idx) / q.list.length) * 100);
  wbOpenModal(`
    ${wbModalHeader('知识点自测', '先回想，再翻看；诚实评价会让复习更有效')}
    <div class="wb-modal-body">
      <div class="wb-quiz">
        <div class="wb-quiz-prog">
          <span>${q.idx + 1} / ${q.list.length}</span>
          <div class="bar"><i style="width:${pct}%"></i></div>
          <span>${wbEsc(e.category || '未分类')}</span>
        </div>
        <div class="wb-quiz-card">
          <span class="q-cat">${wbEsc(e.category || '未分类')}</span>
          <div class="q-title">${wbEsc(e.title)}</div>
          ${q.revealed
            ? `<div class="q-body">${wbEsc(e.content)}</div>`
            : '<div style="font-size:11.5px;color:var(--ink4)">在纸上或心里把答案说一遍，再显示原文</div>'}
        </div>
        <div class="wb-quiz-actions">
          ${q.revealed
            ? `<button class="wb-btn" onclick="wbQuizGrade(0)">不熟</button>
               <button class="wb-btn" onclick="wbQuizGrade(1)">一般</button>
               <button class="wb-btn primary" onclick="wbQuizGrade(2)">熟练</button>`
            : `<button class="wb-btn primary" onclick="wbQuizReveal()">显示答案</button>`}
        </div>
      </div>
    </div>`, { wide: true });
}

function wbQuizReveal() {
  if (!WB.quiz) return;
  WB.quiz.revealed = true;
  wbRenderQuiz();
}

async function wbQuizGrade(quality) {
  const q = WB.quiz;
  if (!q) return;
  const e = q.list[q.idx];
  try {
    await wbReq('/api/wb/knowledge/' + e.id + '/review', {
      method: 'POST',
      body: JSON.stringify({ quality })
    });
  } catch (_) {}
  q.idx += 1;
  q.revealed = false;
  wbRenderQuiz();
  wbReloadKnowledge();
  wbBootstrap();
}

/* —— 课表导入 —— */
function wbImportOpen() {
  WB.importDraft = null;
  wbOpenModal(`
    ${wbModalHeader('导入课表', '支持 Excel / CSV 表格、课表截图，也可以直接粘贴文本')}
    <div class="wb-modal-body">
      <div class="wb-upload" id="wbUploadBox"
        onclick="document.getElementById('wbImpFile').click()"
        ondragover="event.preventDefault();this.classList.add('on')"
        ondragleave="this.classList.remove('on')"
        ondrop="event.preventDefault();this.classList.remove('on');wbImportFile(event.dataTransfer.files[0])">
        <div class="wb-upload-ic"><svg class="ic" viewBox="0 0 24 24"><use href="#i-upload"/></svg></div>
        <b>上传表格或课表截图</b>
        <span>.xlsx / .csv / .txt / .png / .jpg / .webp · 最大 20MB</span>
        <input type="file" id="wbImpFile" accept=".xlsx,.csv,.txt,.png,.jpg,.jpeg,.webp" hidden
          onchange="wbImportFile(this.files[0])" />
      </div>
      <div class="wb-file-state" id="wbImpFileState"></div>
      <label class="wb-inline" style="margin-bottom:12px">
        <input type="checkbox" id="wbImpAiTable" /> 表格用 AI 解析（需已启用 AI 模型；图片必须用 AI 识别）
      </label>

      <div class="wb-import-divider"><span>或粘贴文本</span></div>

      <div class="wb-field">
        <label>课表文本 <span class="hint">每行一门课，建议格式：课程名 周几 第几节 周次 地点 教师</span></label>
        <textarea class="wb-textarea" id="wbImpTxt" style="min-height:130px" placeholder="高等数学 周一 第1-2节 1-16周 教一101 李明老师
数据结构 周三 第3-4节 1-16周 信息楼A305 陈红
大学英语 周二 第1-2节 1-8,11-16周 外语楼204 Emily"></textarea>
      </div>
      <div class="wb-warn" style="color:#5A6086;background:#F6F7FD">表格既支持「一行一门课」的清单，也支持「行=节次、列=星期」的网格课表；解析后可以逐条删除，再确认导入。图片识别会调用你在设置里配置的 AI 模型。</div>
      <div id="wbImpResult"></div>
    </div>
    <div class="wb-modal-ft">
      <label class="wb-inline"><input type="checkbox" id="wbImpReplace" /> 覆盖现有课表</label>
      <span class="sp"></span>
      <button class="wb-btn" onclick="wbCloseModal()">取消</button>
      <button class="wb-btn" onclick="wbImportParse()">解析文本</button>
      <button class="wb-btn primary" id="wbImpCommit" disabled onclick="wbImportCommit()">确认导入</button>
    </div>`, { wide: true });
}

function wbImportRowsHtml() {
  return (WB.importDraft || []).map((c, i) => `
    <div class="wb-import-row">
      <span class="t">${wbEsc(c.title)}</span>
      <span class="m">周${['', '一', '二', '三', '四', '五', '六', '日'][c.weekday]} · ${wbEsc((c.periods || []).join(','))}节 · ${wbEsc(c.weeks || '')}</span>
      <span class="m">${wbEsc(c.location || '—')}</span>
      <span class="m">${wbEsc(c.teacher || '—')}</span>
      <button class="x" onclick="wbImportRemove(${i})"><svg class="ic" viewBox="0 0 24 24"><use href="#i-x"/></svg></button>
    </div>`).join('');
}

function wbRenderImportResult(r, meta = {}) {
  const box = document.getElementById('wbImpResult');
  if (!box) return;
  const rejected = r.rejected || [];
  const conflicts = r.conflicts || [];
  const rows = wbImportRowsHtml();
  const notes = [];
  if (meta.note) {
    const ai = String(meta.source || '').startsWith('ai');
    notes.push(`<div class="${ai ? 'wb-warn' : 'wb-ok'}">${wbEsc(meta.note)}${ai ? '。AI 识别结果请逐条核对，尤其是周次与节次。' : ''}</div>`);
  }
  if (rejected.length) {
    notes.push(`<div class="wb-warn err">${rejected.length} 行没识别出来：${rejected.slice(0, 3).map((x) => wbEsc(x.reason)).join('；')}</div>`);
  }
  if (conflicts.length) {
    notes.push(`<div class="wb-warn">检测到 ${conflicts.length} 处时间冲突：${conflicts.slice(0, 2).map(wbEsc).join('；')}</div>`);
  }
  if (!(WB.importDraft || []).length) {
    notes.push('<div class="wb-warn err">没有解析出课程。表格请确认包含「星期 / 节次」；图片请换一张更清晰、完整的课表截图。</div>');
  }
  box.innerHTML = `
    <div class="wb-import-list">${rows || '<div class="wb-empty">没有可导入的课程</div>'}</div>
    ${notes.join('')}
    ${(WB.importDraft || []).length ? `<div class="wb-ok">解析出 ${WB.importDraft.length} 门课程${rejected.length ? `，${rejected.length} 行需要手动处理` : ''}。</div>` : ''}`;
  const btn = document.getElementById('wbImpCommit');
  if (btn) btn.disabled = !(WB.importDraft || []).length;
  requestAnimationFrame(() => {
    try { box.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch (_) {}
  });
}

async function wbImportParse() {
  const text = wbVal('wbImpTxt').trim();
  const box = document.getElementById('wbImpResult');
  if (!text) return wbToast('请先粘贴课表内容，或上传表格 / 图片');
  if (!box) return;
  box.innerHTML = '<div class="wb-warn" style="color:#5A6086;background:#F6F7FD">正在解析…</div>';
  try {
    const r = await wbReq('/api/wb/schedule/import', { method: 'POST', body: JSON.stringify({ text }) });
    WB.importDraft = r.courses.slice();
    wbRenderImportResult(r);
  } catch (e) {
    box.innerHTML = `<div class="wb-warn err">${wbEsc(e.message)}</div>`;
  }
}

async function wbImportFile(file) {
  if (!file) return;
  const state = document.getElementById('wbImpFileState');
  const box = document.getElementById('wbUploadBox');
  const ext = ('.' + String(file.name || '').split('.').pop()).toLowerCase();
  const allowed = ['.xlsx', '.csv', '.txt', '.png', '.jpg', '.jpeg', '.webp'];
  if (!allowed.includes(ext)) {
    if (state) state.innerHTML = '<div class="wb-file err">只支持 .xlsx / .csv / .txt / .png / .jpg / .webp 文件</div>';
    return;
  }
  const isImage = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext);
  if (isImage && file.size > 8 * 1024 * 1024) {
    if (state) state.innerHTML = '<div class="wb-file err">图片不能超过 8MB，请压缩或裁剪后再上传</div>';
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    if (state) state.innerHTML = '<div class="wb-file err">文件不能超过 20MB</div>';
    return;
  }
  if (state) state.innerHTML = `<div class="wb-file pending">正在解析 ${wbEsc(file.name)}…${isImage ? ' 图片识别会调用 AI 模型' : ''}</div>`;
  if (box) box.classList.remove('on');
  const form = new FormData();
  form.append('file', file);
  const aiBox = document.getElementById('wbImpAiTable');
  if (aiBox && aiBox.checked) form.append('ai', '1');
  try {
    const r = await wbReq('/api/wb/schedule/import/file', { method: 'POST', body: form });
    WB.importDraft = r.courses.slice();
    wbRenderImportResult(r, { note: r.note, source: r.source });
    if (state) state.innerHTML = `<div class="wb-file ok">已读取 ${wbEsc(file.name)}</div>`;
  } catch (e) {
    if (state) state.innerHTML = `<div class="wb-file err">${wbEsc(e.message)}</div>`;
  }
}

function wbImportRemove(i) {
  if (!WB.importDraft) return;
  WB.importDraft.splice(i, 1);
  const rows = WB.importDraft.map((c, idx) => `
    <div class="wb-import-row">
      <span class="t">${wbEsc(c.title)}</span>
      <span class="m">周${['', '一', '二', '三', '四', '五', '六', '日'][c.weekday]} · ${wbEsc(c.periods.join(','))}节 · ${wbEsc(c.weeks)}</span>
      <span class="m">${wbEsc(c.location || '—')}</span>
      <span class="m">${wbEsc(c.teacher || '—')}</span>
      <button class="x" onclick="wbImportRemove(${idx})"><svg class="ic" viewBox="0 0 24 24"><use href="#i-x"/></svg></button>
    </div>`).join('');
  const listEl = document.querySelector('#wbImpResult .wb-import-list');
  if (listEl) listEl.innerHTML = rows || '<div class="wb-empty">没有可导入的课程</div>';
  const btn = document.getElementById('wbImpCommit');
  if (btn) btn.disabled = !WB.importDraft.length;
}

async function wbImportCommit() {
  if (!WB.importDraft || !WB.importDraft.length) return wbToast('先解析出课程再导入');
  const replace = document.getElementById('wbImpReplace');
  try {
    const r = await wbReq('/api/wb/schedule/import/commit', {
      method: 'POST',
      body: JSON.stringify({ courses: WB.importDraft, replace: Boolean(replace && replace.checked) })
    });
    WB.importDraft = null;
    wbCloseModal();
    wbToast(`已导入 ${r.imported} 门课程`);
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

/* —— 学期设置 —— */
function wbAbout() {
  wbOpenModal(`
    ${wbModalHeader('功能大厅 · 使用说明', '9 个面板，数据全部保存在本机')}
    <div class="wb-modal-body">
      <div class="wb-import-list" style="max-height:none;border:none;margin:0">
        <div class="wb-import-row" style="align-items:flex-start">
          <div style="flex:1">
            <b>今日日程 / 课表</b>
            <div style="font-size:11.5px;color:var(--ink3);line-height:1.8;margin-top:2px">当天课程时间轴、到期与逾期待办、到期复习；课表支持粘贴导入、手动编辑与导出 .ics。</div>
          </div>
        </div>
        <div class="wb-import-row" style="align-items:flex-start">
          <div style="flex:1">
            <b>考试 / 成绩</b>
            <div style="font-size:11.5px;color:var(--ink3);line-height:1.8;margin-top:2px">考试时间、地点、座位与开考倒计时；成绩按学分加权计算 GPA、均分和及格率。</div>
          </div>
        </div>
        <div class="wb-import-row" style="align-items:flex-start">
          <div style="flex:1">
            <b>待办 / 知识库</b>
            <div style="font-size:11.5px;color:var(--ink3);line-height:1.8;margin-top:2px">一句话记待办；知识点按课程归档，按 1 / 3 / 7 / 15 / 30 天的节奏提醒复习。</div>
          </div>
        </div>
        <div class="wb-import-row" style="align-items:flex-start">
          <div style="flex:1">
            <b>提示词 / 用量 / 设置</b>
            <div style="font-size:11.5px;color:var(--ink3);line-height:1.8;margin-top:2px">常用问法一键填入输入框；查看每日提问与功能分布；管理学期、提醒与本地数据。</div>
          </div>
        </div>
      </div>
      <div class="wb-warn" style="color:#5A6086;background:#F6F7FD;margin-top:12px;line-height:1.85">
        <b>对话里也能用。</b>试试对这些话：「这周有什么课」「今天有什么安排」「最近有什么考试」
        「我的 GPA 多少」「记一下，下周三交数据结构作业」「记个知识点：TCP 三次握手为什么不是两次」。
      </div>
      <div style="font-size:10.5px;color:var(--ink4);line-height:1.8;margin-top:10px">
        功能面板的课表 / 待办 / 知识点 / 复习能力参考并移植自 CourseRaptor（MIT，本地优先的 AI 学习工作台），
        按本项目的零依赖后端重写；数据只保存在本机 data/workbench.json。
      </div>
    </div>
    <div class="wb-modal-ft">
      <button class="wb-btn" onclick="wbAskNotify()">开启到期通知</button>
      <span class="sp"></span>
      <button class="wb-btn primary" onclick="wbCloseModal()">知道了</button>
    </div>`, { wide: true });
}

function wbOpenSettings() {
  if (WB.summary) wbSwitch('settings');
}

async function wbSaveSettings() {
  const payload = {
    name: wbVal('wbS-name').trim(),
    startDate: wbVal('wbS-date'),
    weeks: Number(wbVal('wbS-weeks'))
  };
  try {
    await wbReq('/api/wb/term', { method: 'PUT', body: JSON.stringify(payload) });
    wbToast('学期设置已保存');
    WB.weekNo = 0;
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

async function wbResetDemo() {
  if (!confirm('会清空当前的课表、待办、知识点、考试与成绩，并恢复演示数据。继续？')) return;
  try {
    await wbReq('/api/wb/reset', { method: 'POST', body: '{}' });
    WB.weekNo = 0;
    WB.gradeTerm = '';
    wbCloseModal();
    wbToast('已恢复演示数据');
    wbRefresh();
  } catch (e) { wbToast(e.message); }
}

function wbAskNotify() {
  if (!window.Notification) return wbToast('当前环境不支持系统通知');
  Notification.requestPermission().then((p) => {
    wbToast(p === 'granted' ? '已开启到期通知' : '未开启通知，仍会在页面内提醒');
  }).catch(() => wbToast('通知权限申请失败'));
}

async function wbDownloadIcs(type) {
  try {
    const token = localStorage.getItem('xw_token') || '';
    const res = await fetch('/api/wb/export/ics?type=' + type, {
      headers: token ? { Authorization: 'Bearer ' + token } : {}
    });
    if (!res.ok) throw new Error('导出失败 ' + res.status);
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const filename = m ? decodeURIComponent(m[1]) : (type === 'todos' ? '晓问校园-待办.ics' : '晓问校园-课表.ics');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    wbToast('已导出 ' + filename);
  } catch (e) { wbToast(e.message); }
}

/* ========================================================================== *
 *  聊天里的学习助理卡片
 * ========================================================================== */

function wbToolCourse(c) {
  return `<div class="tool-course" style="--c:${wbEsc(c.color || '#4A5BF7')}">
    <span class="dot"></span>
    <div class="b"><b>${wbEsc(c.title)}</b><span>${wbEsc(c.location || '地点待定')}${c.teacher ? ' · ' + wbEsc(c.teacher) : ''}</span></div>
    <span class="tm">${wbEsc(c.time || '')}</span>
  </div>`;
}

function wbToolTodo(t, interactive) {
  return `<div class="tool-todo">
    ${interactive ? `<button class="wb-check" title="标记完成" onclick="wbChatTodoDone('${wbEsc(t.id)}', this)">
      <svg class="ic" viewBox="0 0 24 24"><use href="#i-check"/></svg></button>` : ''}
    <div class="b"><b>${wbEsc(t.title)}</b><span class="${t.overdue ? 'over' : ''}">${wbEsc(t.dueLabel)}${t.course ? ' · ' + wbEsc(t.course) : ''}</span></div>
  </div>`;
}

/* ========================================================================== *
 *  AI 回答
 * ========================================================================== */

/** 极简 Markdown：标题 / 列表 / 加粗 / 行内代码 / [P页码] */
function wbMd(text) {
  const inline = (s) => s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[P\s*(\d{1,4})\s*\]/g, '<span class="cite-p">P$1</span>');

  const lines = wbEsc(String(text || '')).split(/\r?\n/);
  let html = '';
  let list = null;
  const closeList = () => {
    if (list) { html += `</${list}>`; list = null; }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) { closeList(); continue; }
    let m = /^(#{1,4})\s+(.*)$/.exec(line);
    if (m) {
      closeList();
      const level = Math.min(4, m[1].length + 2);
      html += `<h${level}>${inline(m[2])}</h${level}>`;
      continue;
    }
    if (/^[-*•]\s+/.test(line)) {
      if (list !== 'ul') { closeList(); html += '<ul>'; list = 'ul'; }
      html += `<li>${inline(line.replace(/^[-*•]\s+/, ''))}</li>`;
      continue;
    }
    if (/^\d+[.、)]\s+/.test(line)) {
      if (list !== 'ol') { closeList(); html += '<ol>'; list = 'ol'; }
      html += `<li>${inline(line.replace(/^\d+[.、)]\s+/, ''))}</li>`;
      continue;
    }
    closeList();
    html += `<p>${inline(line)}</p>`;
  }
  closeList();
  return html || '<p></p>';
}

function wbRenderAiAnswer(d, aiError) {
  WB.aiLast = d;
  const citations = Array.isArray(d.citations) ? d.citations : [];
  WB.aiSources = citations;
  const aiKey = `ai-${++wbAiSeq}`;
  AI_CACHE.set(aiKey, { citations, content: d.content });

  const sources = citations.map((c, i) => `
    <button class="ai-source" onclick="wbOpenAiSourceByKey('${aiKey}', ${i})">
      <span class="ai-source-p">P${wbEsc(c.page)}</span>
      <span class="ai-source-t">
        <b>${wbEsc(c.doc || c.title || '琼台师范学院学生手册')}</b>
        <small>${wbEsc(c.art || c.chapter || '')}</small>
      </span>
      <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg>
    </button>`).join('');

  const warn = aiError
    ? `<div class="ai-warn"><svg class="ic" viewBox="0 0 24 24"><use href="#i-info"/></svg>AI 调用失败，已回退到本地检索：${wbEsc(aiError)}</div>`
    : '';
  const removed = d.removedCitations
    ? `<div class="ai-warn"><svg class="ic" viewBox="0 0 24 24"><use href="#i-info"/></svg>已过滤 ${d.removedCitations} 个未检索到的页码引用。</div>`
    : '';
  const modeText = d.policy === false
    ? '通用对话'
    : citations.length
      ? `已检索 ${citations.length} 条手册条款${d.expanded ? ` · AI 扩展 ${d.expanded} 个检索词` : ''}`
      : '手册未命中 · AI 一般性回答';

  return `
  <div class="msg ai">
    <div class="ava"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg></div>
    <div class="msg-body">
      <div class="bubble ai-bubble">
        <div class="b-head">
          <span class="who">AI 学习助理</span>
          <span class="tag-ai">AI 生成</span>
          <span class="t">刚刚</span>
        </div>
        <div class="ai-meta">
          <svg class="ic" viewBox="0 0 24 24"><use href="#i-bolt"/></svg>
          模型：${wbEsc(d.model || '未标注')} · ${wbEsc(modeText)}
        </div>
        <div class="ai-body">${wbMd(d.content)}</div>
        ${removed}${warn}
        ${sources ? `<div class="ai-sources"><div class="ai-sources-h">依据出处 · 点击打开手册</div>${sources}</div>` : ''}
        <div class="b-foot">
          <button onclick="wbCopyAiByKey('${aiKey}')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-copy"/></svg> 复制</button>
          <button onclick="wbFocusComposer()"><svg class="ic" viewBox="0 0 24 24"><use href="#i-chat"/></svg> 继续追问</button>
          <span class="sp">AI 生成 · 页码来自本地检索</span>
        </div>
      </div>
    </div>
  </div>`;
}

function wbRenderAiError(err) {
  return `
  <div class="msg ai">
    <div class="ava"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg></div>
    <div class="msg-body">
      <div class="bubble">
        <div class="b-head">
          <span class="who">AI 学习助理</span>
          <span class="tag-warn">模型调用失败</span>
        </div>
        <div class="ai-warn">${wbEsc(err || '未知错误')}</div>
        <div class="note">
          <svg class="ic" viewBox="0 0 24 24"><use href="#i-info"/></svg>
          <span>请到「设置 → AI 模型」检查服务地址、API Key 和模型名称，或关闭「启用 AI 回答」改用本地手册检索。</span>
        </div>
        <div class="tool-actions">
          <button class="primary" onclick="openWorkbench('settings')">打开 AI 设置</button>
        </div>
      </div>
    </div>
  </div>`;
}

function wbRenderAiRail(d) {
  const rail = document.getElementById('railBody');
  if (!rail) return;
  const citations = Array.isArray(d && d.citations) ? d.citations : [];
  const list = citations.map((c, i) => `
    <button class="ai-source rail" onclick="wbOpenAiSource(${i})">
      <span class="ai-source-p">P${wbEsc(c.page)}</span>
      <span class="ai-source-t"><b>${wbEsc(c.doc || c.title || '学生手册')}</b><small>${wbEsc(c.art || '')}</small></span>
      <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg>
    </button>`).join('');

  rail.innerHTML = `
    <div class="r-card">
      <div class="rc-hd">
        <div class="rc-t"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg> AI 依据</div>
        <span class="pg-badge">${citations.length} 条</span>
      </div>
      <div class="meta-row"><span>模型</span><b style="font-size:11px">${wbEsc(d && d.model || '未标注')}</b></div>
      <div class="meta-row"><span>回答方式</span><b>${d && d.policy === false ? '通用对话' : (d && d.expanded ? 'AI 扩展检索 · 再生成' : '先检索 · 再生成')}</b></div>
      ${list || '<div class="wb-empty">本次回答没有引用手册条款</div>'}
      <button class="rc-link" onclick="openWorkbench('settings')">
        调整 AI 模型设置 <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg>
      </button>
    </div>
    <div class="r-card">
      <div class="rc-hd"><div class="rc-t"><svg class="ic" viewBox="0 0 24 24"><use href="#i-info"/></svg> 说明</div></div>
      <div style="font-size:11.5px;color:var(--ink3);line-height:1.8">
        AI 回答由你配置的模型生成，页码取自本地检索结果；重要事项仍建议点开原文核对。
      </div>
    </div>`;
}

function wbOpenAiSourceByKey(key, i) {
  const pack = AI_CACHE.get(key);
  wbOpenAiSourceFrom(pack && pack.citations ? pack.citations[i] : null);
}

function wbOpenAiSource(i) {
  wbOpenAiSourceFrom((WB.aiSources || [])[i]);
}

function wbOpenAiSourceFrom(s) {
  if (!s) return;
  if (s.kbId && typeof KB !== 'undefined') {
    const item = KB.find((k) => k.id === s.kbId);
    if (item) { openManual(item); return; }
  }
  openManual({
    mode: 'fulltext',
    id: `ai-src-${s.page || 0}`,
    page: s.page,
    doc: s.doc || s.title || '琼台师范学院学生手册',
    art: s.art || '',
    title: s.doc || '',
    head: s.doc || '',
    headNum: s.art || '',
    text: s.text || '',
    chapter: s.chapter || ''
  });
}

function wbCopyAiByKey(key) {
  const pack = AI_CACHE.get(key);
  const text = pack && pack.content;
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => wbToast('已复制 AI 回答')).catch(() => wbToast('复制失败'));
  } else {
    wbToast('当前环境不支持自动复制');
  }
}

function wbCopyAi() {
  const text = WB.aiLast && WB.aiLast.content;
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => wbToast('已复制 AI 回答')).catch(() => wbToast('复制失败'));
  } else {
    wbToast('当前环境不支持自动复制');
  }
}

function wbFocusComposer() {
  const wrap = document.querySelector('.composer-wrap');
  const input = document.getElementById('composerInput');
  const target = input && wrap && !wrap.classList.contains('hidden')
    ? input
    : document.getElementById('biginput');
  if (target) {
    target.focus();
    try { target.setSelectionRange(target.value.length, target.value.length); } catch (_) {}
  }
}

function wbRenderTool(d) {
  let body = '';
  if (d.tool === 'schedule') {
    const days = (d.days || []).filter((x) => x.courses.length);
    body = days.length
      ? days.map((day) => `<div class="tool-day"><div class="tool-day-h"><b>${wbEsc(day.name)}</b><span>${wbEsc(day.dateLabel)}</span></div>${day.courses.map(wbToolCourse).join('')}</div>`).join('')
      : '<div class="tool-empty">这一周没有排课</div>';
  } else if (d.tool === 'today') {
    const day = d.day || {};
    const courses = (day.courses || []).length
      ? day.courses.map(wbToolCourse).join('')
      : '<div class="tool-empty">今天没有课</div>';
    const todos = (day.todos || []).length
      ? `<div class="tool-day-h" style="margin-top:12px"><b>到期待办</b><span>${day.todos.length} 项</span></div>${day.todos.map((t) => wbToolTodo(t, true)).join('')}`
      : '';
    body = `<div class="tool-day-h"><b>${wbEsc(day.shortDate || '')} ${wbEsc(day.weekdayName || '')}</b><span>第 ${day.week || ''} 周</span></div>${courses}${todos}`;
  } else if (d.tool === 'todos') {
    const groups = (d.list && d.list.groups) || [];
    body = groups.length
      ? groups.map((g) => `<div class="tool-day-h" style="margin-top:10px"><b>${wbEsc(g.label)}</b><span>${g.items.length} 项</span></div>${g.items.map((t) => wbToolTodo(t, true)).join('')}`).join('')
      : '<div class="tool-empty">没有未完成的待办</div>';
  } else if (d.tool === 'todo-created') {
    body = `<div class="tool-confirm">
      <svg class="ic" viewBox="0 0 24 24" style="width:18px;height:18px;stroke:var(--teal);flex:none"><use href="#i-check"/></svg>
      <div class="b"><b>${wbEsc(d.todo.title)}</b><br>截止 ${wbEsc(d.todo.dueLabel)}${d.todo.course ? ' · ' + wbEsc(d.todo.course) : ''}</div>
      <button class="wb-btn" onclick="wbChatTodoDone('${wbEsc(d.todo.id)}', this)">完成</button>
    </div>`;
  } else if (d.tool === 'todo-need-time') {
    body = `<div class="tool-confirm"><div class="b">要记的是「<b>${wbEsc(d.todoDraft.title)}</b>」，什么时候截止？</div></div>
      <div class="tool-actions" style="border:none;padding-top:8px">
        <button onclick="wbQuickTodo(decodeURIComponent('${encodeURIComponent(d.todoDraft.title)}'), 0, this)">今天 23:59</button>
        <button onclick="wbQuickTodo(decodeURIComponent('${encodeURIComponent(d.todoDraft.title)}'), 1, this)">明天 23:59</button>
        <button onclick="wbQuickTodo(decodeURIComponent('${encodeURIComponent(d.todoDraft.title)}'), 3, this)">三天后</button>
      </div>`;
  } else if (d.tool === 'knowledge-created') {
    body = `<div class="tool-kcard">
      <div class="kh"><b>${wbEsc(d.entry.title)}</b><span class="kc">${wbEsc(d.entry.category || '未分类')}</span></div>
      <p>${wbEsc(d.entry.content)}</p>
    </div>`;
  } else if (d.tool === 'knowledge') {
    body = (d.entries && d.entries.length)
      ? d.entries.map((e) => `<div class="tool-kcard">
          <div class="kh"><b>${wbEsc(e.title)}</b><span class="kc">${wbEsc(e.category || '未分类')}</span></div>
          <p>${wbEsc(e.content)}</p>
        </div>`).join('')
      : '<div class="tool-empty">没有符合条件的内容</div>';
  } else if (d.tool === 'exams') {
    const up = (d.exams && d.exams.upcoming) || [];
    body = up.length
      ? up.slice(0, 6).map((e) => `
        <div class="tool-day">
          <div class="tool-day-h"><b>${wbEsc(e.dateLabel)}</b><span>${e.past ? '已结束' : (e.daysLeft === 0 ? '今天' : `还有 ${e.daysLeft} 天`)}</span></div>
          <div class="tool-course" style="--c:#EE5A8C">
            <span class="dot"></span>
            <div class="b"><b>${wbEsc(e.course)}</b><span>${wbEsc(e.timeLabel)} · ${wbEsc(e.location || '地点待定')}${e.seat ? ` · 座位 ${wbEsc(e.seat)}` : ''}</span></div>
          </div>
        </div>`).join('')
      : '<div class="tool-empty">没有将要到来的考试</div>';
  } else if (d.tool === 'grades') {
    const g = d.grades || { entries: [], summary: {} };
    const sum = g.summary || {};
    body = `<div class="tool-confirm">
      <div class="b">加权 GPA <b>${sum.gpa != null ? sum.gpa : '—'}</b> / 4.0 · 加权均分 <b>${sum.avgScore != null ? sum.avgScore : '—'}</b> · ${sum.credits || 0} 学分</div>
    </div>
    ${(g.entries || []).slice(0, 6).map((x) => `
      <div class="tool-todo">
        <div class="b"><b>${wbEsc(x.course)}</b><span>${x.credit} 学分 · ${x.score} 分 · 绩点 ${Number(x.gpa).toFixed(1)} · ${wbEsc(x.type || '')}</span></div>
      </div>`).join('')}`;
  }

  const tab = ({
    schedule: 'schedule', today: 'today', todos: 'todos', knowledge: 'knowledge',
    exams: 'exams', grades: 'grades'
  })[d.tool] || 'today';
  const trace = ({
    schedule: '课表', today: '课表与待办', todos: '待办清单', knowledge: '知识点库',
    'todo-created': '待办清单', 'todo-need-time': '待办解析', 'knowledge-created': '知识库',
    exams: '考试安排', grades: '成绩数据'
  })[d.tool] || '学习工作台';

  const extra = d.tool === 'knowledge'
    ? `<button onclick="wbQuizStart()">开始自测</button>`
    : d.tool === 'schedule'
      ? `<button onclick="wbDownloadIcs('schedule')">导出 ICS</button>`
      : d.tool === 'exams'
        ? `<button onclick="wbDownloadIcs('exams')">导出 ICS</button>`
        : d.tool === 'grades'
          ? `<button onclick="openWorkbench('grades')">查看全部成绩</button>`
          : '';

  return `
  <div class="msg ai">
    <div class="ava"><svg class="ic" viewBox="0 0 24 24"><use href="#i-target"/></svg></div>
    <div class="msg-body">
      <div class="bubble">
        <div class="b-head">
          <span class="who">学习助理</span>
          <span class="tag-wb">工作台联动</span>
          <span class="t">刚刚</span>
        </div>
        <div class="tool-trace"><svg class="ic" viewBox="0 0 24 24"><use href="#i-bolt"/></svg> 已读取你的${wbEsc(trace)}</div>
        <p class="lead">${wbEsc(d.summary)}</p>
        ${body}
        <div class="tool-actions">
          <button class="primary" onclick="openWorkbench('${tab}')">打开功能面板</button>
          ${extra}
        </div>
      </div>
    </div>
  </div>`;
}

function wbRenderRail() {
  const rail = document.getElementById('railBody');
  if (!rail) return;
  const s = WB.summary;
  if (!s) {
    if (!WB.railLoading) {
      WB.railLoading = true;
      wbBootstrap().finally(() => {
        WB.railLoading = false;
        if (WB.summary) wbRenderRail();
      });
    }
    return;
  }
  rail.innerHTML = `
    <div class="r-card">
      <div class="rc-hd">
        <div class="rc-t"><svg class="ic" viewBox="0 0 24 24"><use href="#i-grid"/></svg> 功能面板</div>
        <span class="pg-badge">${wbEsc(s.weekLabel)}</span>
      </div>
      <div class="meta-row"><span>今日课程</span><b>${s.stats.todayCourses} 节</b></div>
      <div class="meta-row"><span>未完成待办</span><b>${s.stats.todosOpen} 项</b></div>
      <div class="meta-row"><span>待复习知识点</span><b>${s.stats.reviewDue} 个</b></div>
      <button class="rc-link" onclick="openWorkbench('today')">
        打开功能面板 <svg class="ic" viewBox="0 0 24 24"><use href="#i-arrow"/></svg>
      </button>
    </div>
    <div class="r-card">
      <div class="rc-hd"><div class="rc-t"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg> 还能这样问</div></div>
      <div class="rel">
        <button onclick="wbAsk('今天有什么安排')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg><span>今天有什么安排？</span></button>
        <button onclick="wbAsk('这周有什么课')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg><span>这周有什么课？</span></button>
        <button onclick="wbAsk('我有哪些待办')"><svg class="ic" viewBox="0 0 24 24"><use href="#i-spark"/></svg><span>我有哪些待办？</span></button>
      </div>
    </div>`;
}

function wbAfterTool(d) {
  if (d && (d.tool === 'todo-created' || d.tool === 'knowledge-created' || d.tool === 'todo-need-time')) {
    wbRefresh();
  } else {
    wbBootstrap();
  }
}

function wbAsk(q) {
  closeWorkbench();
  if (typeof window.ask === 'function') window.ask(q);
}

async function wbChatTodoDone(id, el) {
  try {
    await wbReq('/api/wb/todos/' + id, { method: 'PUT', body: JSON.stringify({ done: true }) });
    if (el) { el.classList.add('on'); el.disabled = true; }
    wbToast('已完成');
    wbBootstrap();
  } catch (e) { wbToast(e.message); }
}

async function wbQuickTodo(title, offset, el) {
  if (el) el.disabled = true;
  const d = new Date();
  d.setDate(d.getDate() + offset);
  try {
    await wbReq('/api/wb/todos', {
      method: 'POST',
      body: JSON.stringify({ title, dueAt: `${wbYmd(d)}T23:59` })
    });
    wbToast('已加入待办');
    wbBootstrap();
  } catch (e) {
    if (el) el.disabled = false;
    wbToast(e.message);
  }
}

/* ========================================================================== *
 *  到期提醒
 * ========================================================================== */

function wbStartReminders() {
  if (wbReminderTimer) return;
  wbReminderTimer = setInterval(wbCheckReminders, 60000);
}

function wbCheckReminders() {
  const app = document.getElementById('app');
  if (app && app.classList.contains('hidden')) return;
  const s = WB.summary;
  if (!s || !s.today || !Array.isArray(s.today.todos)) return;
  const now = Date.now();
  for (const t of s.today.todos) {
    if (t.done) continue;
    const due = new Date(t.dueAt).getTime();
    const diff = due - now;
    if (diff <= 0 || diff > 30 * 60000) continue;
    const key = `xw_remind_${t.id}_${t.dueAt}`;
    if (localStorage.getItem(key)) continue;
    localStorage.setItem(key, '1');
    const msg = `还有 ${Math.max(1, Math.round(diff / 60000))} 分钟：「${t.title}」要截止了`;
    wbToast(msg);
    try {
      if (window.Notification && Notification.permission === 'granted') {
        new Notification('晓问校园 · 待办提醒', { body: msg });
      }
    } catch (_) {}
  }
}

/* ========================================================================== *
 *  初始化：接管 enterApp / ask / newChat
 * ========================================================================== */

function wbHook() {
  const origEnterApp = window.enterApp;
  if (typeof origEnterApp === 'function') {
    window.enterApp = function (...args) {
      const r = origEnterApp.apply(this, args);
      wbBootstrap();
      wbStartReminders();
      return r;
    };
  }

  const origAsk = window.ask;
  if (typeof origAsk === 'function') {
    window.ask = function (...args) {
      if (document.getElementById('app') && document.getElementById('app').classList.contains('wb-mode')) {
        closeWorkbench();
      }
      return origAsk.apply(this, args);
    };
  }

  const origNewChat = window.newChat;
  if (typeof origNewChat === 'function') {
    window.newChat = function (...args) {
      closeWorkbench();
      return origNewChat.apply(this, args);
    };
  }

  wbBootstrap();
  wbStartReminders();

  // 直达工作台（截图 / 演示链接）：?desktop=1&wb=schedule
  const params = new URLSearchParams(location.search);
  const direct = params.get('wb');
  if (direct) {
    setTimeout(() => openWorkbench(direct), 700);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', wbHook);
} else {
  wbHook();
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeHall(); wbCloseModal(); }
});
