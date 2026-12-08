'use strict';
/* ============================================================================
 *  晓问校园 · 学习工作台（课表 / 待办 / 今日安排 / 知识点）
 *  ---------------------------------------------------------------------------
 *  能力来自 CourseRaptor（本地优先的 AI 学习工作台），按「晓问校园」的
 *  零依赖后端风格重写：
 *    · 只用 Node 内置模块，数据落在 data/workbench.json（本地优先）
 *    · 周次展开、节次作息、课表文本解析、待办口语解析、ICS 导出
 *    · 为 AI 对话提供「学习助理」意图识别：查课表、记待办、整理今日、
 *      记知识点，均可被 /api/ask 直接调用
 * ==========================================================================*/

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WEEKDAYS = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];

/* 默认作息：可按学校实际调整（设置里也能改开学日期与总周数） */
const DEFAULT_PERIODS = [
  { no: 1, start: '08:00', end: '08:45' },
  { no: 2, start: '08:55', end: '09:40' },
  { no: 3, start: '10:00', end: '10:45' },
  { no: 4, start: '10:55', end: '11:40' },
  { no: 5, start: '14:00', end: '14:45' },
  { no: 6, start: '14:55', end: '15:40' },
  { no: 7, start: '16:00', end: '16:45' },
  { no: 8, start: '16:55', end: '17:40' },
  { no: 9, start: '19:00', end: '19:45' },
  { no: 10, start: '19:55', end: '20:40' },
  { no: 11, start: '20:50', end: '21:35' },
  { no: 12, start: '21:45', end: '22:30' }
];

const COLORS = ['#4A5BF7', '#0BB4A0', '#F0A020', '#EE5A8C', '#7B4DFF', '#2E9BE6', '#E0684B', '#5C9E3D'];

/* ========================================================================== *
 *  0. 日期 / 时间小工具（全部按本机时区处理，日期串不带时区）
 * ========================================================================== */

function pad2(n) { return String(n).padStart(2, '0'); }
function ymd(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}
function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function weekdayOf(d) { const w = d.getDay(); return w === 0 ? 7 : w; }
function mondayOnOrBefore(d) {
  const x = startOfDay(d);
  return addDays(x, -(weekdayOf(x) - 1));
}
function minutesOf(hhmm) {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}
function parseDueAt(v) {
  if (!v) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(v));
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
function toLocalStamp(d) { return `${ymd(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function dateCn(d) { return `${d.getMonth() + 1}月${d.getDate()}日`; }

const CN_NUM = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5,
  六: 6, 七: 7, 八: 8, 九: 9, 十: 10
};

/** 中文数字 / 阿拉伯数字 → 数字（支持 1–99 的常见写法） */
function toNumber(str) {
  const s = String(str == null ? '' : str).trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  if (s.length === 1) return CN_NUM[s] != null ? CN_NUM[s] : NaN;
  if (s === '十') return 10;
  let total = 0;
  let current = 0;
  for (const ch of s) {
    if (ch === '十') {
      current = current === 0 ? 1 : current;
      total += current * 10;
      current = 0;
    } else if (CN_NUM[ch] != null) {
      current = CN_NUM[ch];
    } else {
      return NaN;
    }
  }
  return total + current;
}

function weekdayFromCn(ch) {
  if (ch === '天' || ch === '日') return 7;
  if (/[1-7]/.test(ch)) return Number(ch);
  return CN_NUM[ch] && CN_NUM[ch] <= 7 ? CN_NUM[ch] : null;
}

/* ========================================================================== *
 *  1. 学期 / 周次 / 节次
 * ========================================================================== */

/** 展开周次表达式："1-16"、"1-8,11-16"、"1-15(单)"、"3,5,7-9" */
function expandWeeks(spec) {
  if (!spec) return [];
  const s = String(spec).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248));
  const oddOnly = /[（(]\s*单\s*[)）]/.test(s);
  const evenOnly = /[（(]\s*双\s*[)）]/.test(s);
  const out = new Set();
  for (const seg of s.split(/[,，、;；]/)) {
    const m = /(\d+)\s*[-~—–至到]\s*(\d+)|(\d+)/.exec(seg);
    if (!m) continue;
    const start = Number(m[1] != null ? m[1] : m[3]);
    const end = m[2] != null ? Number(m[2]) : start;
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    for (let w = Math.min(start, end); w <= Math.max(start, end); w++) {
      if (oddOnly && w % 2 === 0) continue;
      if (evenOnly && w % 2 === 1) continue;
      out.add(w);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** 节次 → 时间区间（用学期作息表） */
function periodRange(term, periods) {
  const list = Array.isArray(periods) ? periods : [];
  if (!list.length) return '';
  const table = (term && term.periods && term.periods.length ? term.periods : DEFAULT_PERIODS);
  const map = new Map(table.map((p) => [p.no, p]));
  const first = map.get(Math.min(...list));
  const last = map.get(Math.max(...list));
  if (!first || !last) return '';
  return `${first.start}-${last.end}`;
}

function periodsLabel(periods) {
  const list = Array.isArray(periods) ? periods : [];
  if (!list.length) return '';
  const a = Math.min(...list);
  const b = Math.max(...list);
  return a === b ? `第${a}节` : `第${a}-${b}节`;
}

/** 把某天所在的教学周算出来（1 起；开学前为 0，超过总周数为 weeks+1） */
function weekOfDate(term, date) {
  const start = parseYmd(term && term.startDate);
  if (!start) return { week: 1, before: false, after: false };
  const diff = Math.round((startOfDay(date) - start) / 86400000);
  const total = Math.max(1, Number(term.weeks) || 18);
  if (diff < 0) return { week: 0, before: true, after: false };
  const w = Math.floor(diff / 7) + 1;
  if (w > total) return { week: total, before: false, after: true, rawWeek: w };
  return { week: w, before: false, after: false };
}

/** 第 week 周的周一 */
function mondayOfWeek(term, week) {
  const start = parseYmd(term && term.startDate) || mondayOnOrBefore(new Date());
  return addDays(start, (Math.max(1, Number(week) || 1) - 1) * 7);
}

/** 默认学期：8 月起算秋季，否则春季 */
function defaultTerm(now) {
  const date = now || new Date();
  const y = date.getFullYear();
  const m = date.getMonth() + 1;
  let startYear;
  let name;
  let anchor;
  if (m >= 8) {
    startYear = y;
    name = `${y}-${y + 1} 学年第一学期`;
    anchor = new Date(y, 8, 1);
  } else {
    startYear = y - 1;
    name = `${y - 1}-${y} 学年第二学期`;
    anchor = new Date(y, 2, 1);
  }
  return {
    name,
    startDate: ymd(mondayOnOrBefore(anchor)),
    weeks: 18,
    periods: DEFAULT_PERIODS.map((p) => ({ ...p })),
    updatedAt: Date.now()
  };
}

/* ========================================================================== *
 *  2. 课表文本解析（不依赖模型：按行识别 课程/星期/节次/周次/地点/教师）
 * ========================================================================== */

function cleanToken(s) {
  return String(s == null ? '' : s).replace(/^[\s,，、|;；:：]+|[\s,，、|;；:：]+$/g, '').trim();
}

function isTeacherToken(t) {
  if (/(?:老师|教师|教授|讲师|助教)$/.test(t) && t.length <= 12) return true;
  return /^[A-Za-z][A-Za-z.\s]{1,20}$/.test(t) && !/\d/.test(t);
}
function isLocationToken(t) {
  if (/(?:楼|馆|场|厅|机房|实验室|校区)/.test(t)) return true;
  if (/^教[一二三四五六七八九十\d]+\s*[A-Za-z]?\d*$/.test(t)) return true;
  if (/^[A-Za-z]?\d{3,4}[A-Za-z]?$/.test(t)) return true;
  if (/室/.test(t) && /\d/.test(t)) return true;
  return false;
}

/** 解析单段课程描述（可能来自 "周一 1-2节 高数 教一101 1-16周"） */
function parseCourseFragment(fragment, term) {
  let s = String(fragment || '')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248))
    .replace(/[（]/g, '(').replace(/[）]/g, ')')
    .trim();
  if (!s) return null;

  // 星期
  const wm = /(?:星期|周|礼拜)\s*([一二三四五六日天1-7])/.exec(s);
  if (!wm) return null;
  const weekday = weekdayFromCn(wm[1]);
  if (!weekday) return null;
  s = s.replace(wm[0], ' ');

  // 节次：第1-2节 / 1、2节 / 第3节 / 第1,2,3节
  let periods = [];
  const pm = /(?:第\s*)?([0-9]{1,2}(?:\s*[-~—–至到,，、]\s*[0-9]{1,2})*)\s*节/.exec(s);
  if (pm) {
    periods = [];
    for (const part of pm[1].split(/[,，、]/)) {
      const r = /(\d+)\s*[-~—–至到]\s*(\d+)/.exec(part);
      if (r) {
        const a = Number(r[1]);
        const b = Number(r[2]);
        for (let p = Math.min(a, b); p <= Math.max(a, b); p++) periods.push(p);
      } else if (/^\s*\d+\s*$/.test(part)) {
        periods.push(Number(part));
      }
    }
    s = s.replace(pm[0], ' ');
  } else {
    const pcn = /第\s*([一二三四五六七八九十]{1,2})\s*节/.exec(s);
    if (pcn) {
      periods = [toNumber(pcn[1])];
      s = s.replace(pcn[0], ' ');
    }
  }
  periods = [...new Set(periods.filter((p) => Number.isInteger(p) && p >= 1 && p <= 20))].sort((a, b) => a - b);

  // 周次：1-16周 / 第1-8周 / 1-16周(单) / 1-8,11-16周 / 3周
  let weeks = '';
  const wkm = /(?:第\s*)?((?:\d{1,2}(?:\s*[-~—–至到]\s*\d{1,2})?\s*[,，、]\s*)*\d{1,2}(?:\s*[-~—–至到]\s*\d{1,2})?)\s*周(?:\s*\(?\s*(单|双)\s*\)?)?/.exec(s);
  if (wkm) {
    weeks = wkm[1].replace(/\s+/g, '') + (wkm[2] ? `(${wkm[2]})` : '');
    s = s.replace(wkm[0], ' ');
  }

  // 剩余 token：课程名 / 地点 / 教师
  const tokens = s.split(/[\s\t,，、|;；]+/).map(cleanToken).filter(Boolean);
  let title = '';
  let titleIndex = -1;
  let location = '';
  let teacher = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!teacher && /(?:老师|教师|教授|讲师|助教)$/.test(t)) { teacher = t; continue; }
    if (!location && isLocationToken(t)) { location = t; continue; }
    if (!title) { title = t; titleIndex = i; }
  }
  // 没有「老师」后缀的教师名：课程名之后 2–4 个汉字、且不是地点
  if (!teacher) {
    for (let i = titleIndex + 1; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === location) continue;
      if (/^[\u4e00-\u9fa5]{2,4}$/.test(t)) { teacher = t; break; }
      if (/^[A-Za-z][A-Za-z.\s]{1,20}$/.test(t) && !/\d/.test(t)) { teacher = t; break; }
    }
  }
  if (!title) return null;

  return {
    title: title.slice(0, 60),
    weekday,
    periods,
    weeks: weeks || `1-${(term && term.weeks) || 18}`,
    location: location.slice(0, 60),
    teacher: teacher.slice(0, 30)
  };
}

/**
 * 整段课表文本 → 课程草稿。
 * 一行可以包含多个时段（用分号隔开），后续时段会继承课程名、地点、教师。
 */
function parseScheduleText(text, term) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const courses = [];
  const rejected = [];
  const seen = new Set();

  for (const line of lines) {
    if (/^(课程名称|课程表|课表|节次|星期一|星期|周次|时间)/.test(line) &&
      !/(?:星期|周|礼拜)\s*[一二三四五六日天1-7]/.test(line)) {
      continue;
    }
    const parts = line.split(/[;；]/).map((x) => x.trim()).filter(Boolean);
    let inherited = null;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      let parsed = parseCourseFragment(part, term);
      if (!parsed && inherited) {
        // 后续时段可能只有 "周三 3-4节"：补上课程名再试
        parsed = parseCourseFragment(`${inherited.title} ${part}`, term);
      }
      if (!parsed) {
        if (i === 0) rejected.push({ line, reason: '没能识别出「星期 + 第几节」，请按 课程名 周几 第几节 周次 地点 教师 排列' });
        continue;
      }
      if (i > 0 && inherited) {
        parsed = {
          ...parsed,
          title: inherited.title || parsed.title,
          location: parsed.location || inherited.location,
          teacher: parsed.teacher || inherited.teacher,
          weeks: parsed.weeks && !/^1-\d+$/.test(parsed.weeks) ? parsed.weeks : inherited.weeks || parsed.weeks
        };
      }
      if (!parsed.periods.length) {
        rejected.push({ line, reason: '缺少节次（如「第1-2节」）' });
        continue;
      }
      inherited = parsed;
      const key = `${parsed.title}|${parsed.weekday}|${parsed.periods.join(',')}|${parsed.weeks}`;
      if (seen.has(key)) continue;
      seen.add(key);
      courses.push(parsed);
    }
  }

  // 冲突：同一天、节次有交集、周次有交集
  const conflicts = [];
  for (let i = 0; i < courses.length; i++) {
    for (let j = i + 1; j < courses.length; j++) {
      const a = courses[i];
      const b = courses[j];
      if (a.weekday !== b.weekday) continue;
      if (!a.periods.some((p) => b.periods.includes(p))) continue;
      const aw = new Set(expandWeeks(a.weeks));
      const overlap = expandWeeks(b.weeks).filter((w) => aw.has(w));
      if (overlap.length) {
        conflicts.push(`「${a.title}」与「${b.title}」在${WEEKDAYS[a.weekday]}第 ${a.periods.join(',')} / ${b.periods.join(',')} 节重叠（第 ${overlap.slice(0, 4).join(',')} 周）`);
      }
    }
  }

  return { courses, rejected, conflicts };
}

/* ========================================================================== *
 *  3. 待办口语解析（"周五下午三点前交实验报告" → 标题 + 截止时间 + 课程）
 * ========================================================================== */

const TIME_RE = /(?:(上午|中午|下午|晚上|傍晚|早上|凌晨)\s*)?(\d{1,2}|[零〇一二三四五六七八九十两]{1,3})\s*[点時时](?:\s*(半|一刻|三刻|\d{1,2}\s*分?))?\s*(之前|以前|前)?/;
const CLOCK_RE = /(\d{1,2})\s*[:：]\s*(\d{1,2})\s*(之前|以前|前)?/;
const WEEK_RE = /(下周|下星期|下个星期|下礼拜|这周|本周|这个星期|这星期|这礼拜|周|星期|礼拜)\s*([一二三四五六日天1-7])/;

function parseTodoText(text, now, courses) {
  const baseNow = now || new Date();
  const original = String(text == null ? '' : text).trim();
  let s = original
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248))
    .replace(/[：]/g, ':')
    .replace(/[，]/g, ',')
    .replace(/[（]/g, '(').replace(/[）]/g, ')');

  // 去掉「记一下 / 提醒我 / 加个待办」这类指令前缀
  s = s.replace(/^(?:帮我|帮忙|请|麻烦)?\s*(?:记一下|记下|记录一下|记录|提醒我|提醒|加个待办|添加待办|新建待办|建个待办|记个待办|记一个待办|加一下|记个|记一个|加个)\s*[，,:：;；]?\s*/, '');

  const src = s.trim();

  // ——— 日期 ———
  let date = null;
  let explicitToday = false;
  let bareWeekday = false;

  if (/今天|今日/.test(src)) { date = startOfDay(baseNow); explicitToday = true; }
  else if (/明天|明日|明早/.test(src)) { date = addDays(startOfDay(baseNow), 1); }
  else if (/大后天/.test(src)) { date = addDays(startOfDay(baseNow), 3); }
  else if (/后天/.test(src)) { date = addDays(startOfDay(baseNow), 2); }
  else {
    const md = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(src);
    if (md) {
      let y = baseNow.getFullYear();
      let d = new Date(y, Number(md[1]) - 1, Number(md[2]));
      if (d < startOfDay(baseNow)) d = new Date(y + 1, Number(md[1]) - 1, Number(md[2]));
      date = startOfDay(d);
    } else {
      const wm = WEEK_RE.exec(src);
      if (wm) {
        const target = weekdayFromCn(wm[2]);
        const today = startOfDay(baseNow);
        const cur = weekdayOf(baseNow);
        if (/下周|下星期|下个星期|下礼拜/.test(wm[1])) {
          date = addDays(today, 8 - cur + (target - 1));
        } else {
          date = addDays(today, target - cur);
          bareWeekday = true;
          if (date < today) date = addDays(date, 7);
        }
      }
    }
  }

  // ——— 时刻 ———
  let hour = null;
  let minute = 0;
  const cm = CLOCK_RE.exec(src);
  if (cm) {
    hour = Number(cm[1]);
    minute = Math.min(59, Number(cm[2]));
  } else {
    const tm = TIME_RE.exec(src);
    if (tm) {
      hour = toNumber(tm[2]);
      const ap = tm[1];
      if (ap && (ap === '下午' || ap === '晚上' || ap === '傍晚') && hour < 12) hour += 12;
      if (ap === '中午' && hour < 6) hour += 12;
      if (ap === '凌晨' && hour === 12) hour = 0;
      const tail = tm[3];
      if (tail === '半') minute = 30;
      else if (tail === '一刻') minute = 15;
      else if (tail === '三刻') minute = 45;
      else if (tail && /^\d+/.test(tail)) minute = Math.min(59, parseInt(tail, 10));
    }
  }

  // 只有时刻没有日期：今天还没到就今天，否则明天
  if (!date && hour != null) {
    const candidate = new Date(baseNow.getFullYear(), baseNow.getMonth(), baseNow.getDate(), hour, minute);
    date = candidate.getTime() > baseNow.getTime() ? startOfDay(baseNow) : addDays(startOfDay(baseNow), 1);
  }
  // 只有日期没有时刻：默认当天 23:59
  if (date && hour == null) { hour = 23; minute = 59; }
  // 只说了「周五」而当天已经过了这一时刻：顺延到下周
  if (date && bareWeekday && hour != null && !explicitToday) {
    const candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute);
    if (candidate.getTime() <= baseNow.getTime()) date = addDays(date, 7);
  }

  const due = date && hour != null
    ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute)
    : null;

  // ——— 标题：去掉日期 / 时刻 / 指令后的剩余部分 ———
  let title = src;
  title = title.replace(/(?:今天|今日|明天|明日|明早|后天|大后天)/g, ' ');
  title = title.replace(/(?:下周|下星期|下个星期|下礼拜|这周|本周|这个星期|这星期|这礼拜|星期|礼拜|周)\s*[一二三四五六日天1-7]/g, ' ');
  title = title.replace(/(?:下周|下星期|下个星期|下礼拜|这周|本周|这个星期|这星期|这礼拜)/g, ' ');
  title = title.replace(/\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g, ' ');
  title = title.replace(CLOCK_RE, ' ');
  title = title.replace(TIME_RE, ' ');
  title = title.replace(/(?:之前|以前)/g, ' ');
  title = title.replace(/^\s*前\s*/, ' ');
  title = title.replace(/^[\s,，、;；:：。.!！?？]+/, '')
    .replace(/[\s,，、;；:：]+$/, '')
    .replace(/^(?:记得|别忘了|记得要|要)\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) title = original.replace(/^(?:帮我|帮忙|请|麻烦)?\s*(?:记一下|记下|记录|提醒我|提醒)[，,:：\s]*/, '').trim();
  if (!title) title = '新待办';

  // ——— 课程归属 ———
  let course = '';
  const hay = `${original} ${title}`;
  const list = Array.isArray(courses) ? courses : [];
  for (const c of list) {
    const core = coreName(c.title);
    if (core && core.length >= 2 && hay.includes(core)) { course = c.title; break; }
  }

  return {
    title: title.slice(0, 100),
    dueAt: due ? toLocalStamp(due) : null,
    dueLabel: due ? dueLabel(due, baseNow) : '',
    course,
    hasTime: hour != null,
    hasDate: Boolean(date)
  };
}

/* ========================================================================== *
 *  4. 知识点解析
 * ========================================================================== */

function coreName(title) {
  return String(title || '')
    .replace(/[（(【〔][^（）()【】〕]*[）)】〕]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

const COURSE_ALIASES = [
  [/高数/g, '高等数学'],
  [/大物/g, '大学物理'],
  [/大英/g, '大学英语'],
  [/线代/g, '线性代数'],
  [/概统/g, '概率论与数理统计'],
  [/计网/g, '计算机网络'],
  [/数构/g, '数据结构']
];

function canonicalName(title) {
  const stripped = String(title || '')
    .replace(/[（(【〔][^（）()【】〕]*[）)】〕]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped || String(title || '').trim();
}

function matchCategory(text, subject, courses) {
  const list = (Array.isArray(courses) ? courses : [])
    .map((c) => ({ title: canonicalName(c.title), core: coreName(c.title) }))
    .filter((c) => c.core)
    .sort((a, b) => b.core.length - a.core.length);

  const hintRaw = String(subject || '').trim();
  if (hintRaw) {
    let hint = coreName(hintRaw);
    for (const [re, full] of COURSE_ALIASES) hint = hint.replace(re, coreName(full));
    if (hint.length >= 2) {
      const exact = list.find((c) => c.core === hint);
      if (exact) return exact.title;
      const loose = list.find((c) => c.core.includes(hint) || hint.includes(c.core));
      if (loose) return loose.title;
      return hintRaw.slice(0, 30);
    }
  }
  const hay = coreName(text);
  const hit = list.find((c) => hay.includes(c.core));
  return hit ? hit.title : '';
}

function parseKnowledgeText(text, courses) {
  let s = String(text || '').trim();
  if (!s) return null;
  s = s.replace(/^(?:帮我|帮忙|请|麻烦)?\s*(?:记一下|记下|记录一下|记录|记个|记一个|添加|新增)\s*(?:这个)?\s*(?:知识点|笔记|知识)?\s*[：:,，]?\s*/, '');

  let subject = '';
  const sm = /(?:归到|归类到|放到|属于|课程|科目)\s*[：: ]?\s*([^\s，,。；;、]{1,20})/.exec(s);
  if (sm) {
    subject = sm[1];
    s = s.replace(sm[0], ' ').trim();
  }

  let title = '';
  let content = '';
  const idx = s.search(/[：:]/);
  if (idx > 0) {
    title = s.slice(0, idx).trim();
    content = s.slice(idx + 1).trim();
  } else {
    const clause = s.split(/[。；;\n，,]/)[0].trim();
    title = clause.length >= 4 ? clause : s.slice(0, 24);
    content = s.trim();
  }
  title = title.replace(/^[\s,，、;；:：。.!！?？]+|[\s,，、;；:：。.!！?？]+$/g, '');
  content = content.replace(/^[\s,，、;；:：。]+|[\s,，、;；:：。]+$/g, '');
  if (!content) return null;
  if (title.length > 60) title = title.slice(0, 60);

  return {
    title: title || content.slice(0, 24),
    content: content.slice(0, 2000),
    subject: subject || '',
    category: matchCategory(`${title}\n${content}`, subject, courses)
  };
}

/* ========================================================================== *
 *  5. 存储层
 * ========================================================================== */

function newId() { return crypto.randomBytes(8).toString('hex'); }
function cleanStr(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }
function colorFor(title) {
  let h = 0;
  for (const ch of String(title)) h = (h * 31 + ch.charCodeAt(0)) % 997;
  return COLORS[h % COLORS.length];
}

/** 课程字段收口：宽进严出，非法字段给出可读错误 */
function sanitizeCourse(raw, term, fallbackId) {
  const title = cleanStr(raw && raw.title, 60);
  if (!title) throw new Error('课程名不能为空');
  const weekday = Number(raw && raw.weekday);
  if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) throw new Error('星期应为 1-7');
  const rawPeriods = Array.isArray(raw && raw.periods) ? raw.periods : [raw && raw.periods];
  const periods = [...new Set(rawPeriods.map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 20))]
    .sort((a, b) => a - b);
  if (!periods.length) throw new Error('请至少选择一个节次');
  let weeks = cleanStr(raw && raw.weeks, 40) || `1-${(term && term.weeks) || 18}`;
  if (!expandWeeks(weeks).length) throw new Error(`周次「${weeks}」解析不出任何周`);
  const colorRaw = cleanStr(raw && raw.color, 20);
  const color = /^#[0-9a-fA-F]{6}$/.test(colorRaw) ? colorRaw : colorFor(title);
  return {
    id: cleanStr(raw && raw.id, 40) || fallbackId || newId(),
    title,
    teacher: cleanStr(raw && raw.teacher, 30),
    location: cleanStr(raw && raw.location, 60),
    weekday,
    periods,
    weeks,
    color,
    note: cleanStr(raw && raw.note, 200),
    updatedAt: Date.now()
  };
}

/* —— 文件 / AI 导入的字段归一化 —— */
function normalizeImportWeekday(value) {
  if (typeof value === 'number' && value >= 1 && value <= 7) return value;
  const s = String(value || '');
  const m = /(?:周|星期|礼拜)?\s*([一二三四五六日天1-7])/.exec(s);
  if (!m) return Number(value);
  if (/[1-7]/.test(m[1])) return Number(m[1]);
  return ({ 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 })[m[1]] || 0;
}

function normalizeImportPeriods(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map(Number).filter((p) => Number.isInteger(p) && p >= 1 && p <= 20))].sort((a, b) => a - b);
  }
  if (typeof value === 'number') return [value];
  const out = new Set();
  for (const part of String(value || '').split(/[,，、;；]/)) {
    const range = /(\d{1,2})\s*[-~—–至到]\s*(\d{1,2})/.exec(part);
    if (range) {
      for (let p = Number(range[1]); p <= Number(range[2]); p++) out.add(p);
    } else {
      const one = /(\d{1,2})/.exec(part);
      if (one) out.add(Number(one[1]));
    }
  }
  return [...out].filter((p) => p >= 1 && p <= 20).sort((a, b) => a - b);
}

function normalizeImportWeeks(value, term) {
  const fallback = `1-${(term && term.weeks) || 18}`;
  let s = String(value || '').trim();
  if (!s) return fallback;
  s = s
    .replace(/[（]/g, '(').replace(/[）]/g, ')')
    .replace(/[，、]/g, ',')
    .replace(/[~—–至到]/g, '-')
    .replace(/\s+/g, '')
    .replace(/^第/, '')
    .replace(/周/g, '');

  let parity = '';
  const pm = /\((单|双)\)/.exec(s);
  if (pm) {
    parity = pm[1];
    s = s.replace(pm[0], '');
  } else {
    const pm2 = /(单|双)/.exec(s);
    if (pm2) {
      parity = pm2[1];
      s = s.replace(pm2[0], '');
    }
  }
  s = s.replace(/\(\)/g, '').replace(/^,+|,+$/g, '');
  if (!/\d/.test(s)) return fallback;
  return s + (parity ? `(${parity})` : '');
}

function sanitizeTodo(raw, now) {
  const title = cleanStr(raw && raw.title, 100);
  if (!title) throw new Error('请填写待办内容');
  const due = parseDueAt(raw && raw.dueAt);
  if (!due) throw new Error('请选择有效的截止时间');
  return {
    id: cleanStr(raw && raw.id, 40) || newId(),
    title,
    dueAt: toLocalStamp(due),
    course: cleanStr(raw && raw.course, 60),
    priority: raw && raw.priority === 'high' ? 'high' : 'normal',
    note: cleanStr(raw && raw.note, 300),
    done: Boolean(raw && raw.done),
    createdAt: Number(raw && raw.createdAt) || Date.now(),
    updatedAt: (now || new Date()).getTime(),
    notifiedAt: Number(raw && raw.notifiedAt) || 0
  };
}

/* —— 考试 / 成绩 / 提示词 —— */
function sanitizeExam(raw, now) {
  const course = cleanStr(raw && (raw.course || raw.title), 60);
  if (!course) throw new Error('请填写考试课程');
  const date = parseYmd(raw && raw.date);
  if (!date) throw new Error('考试日期格式应为 YYYY-MM-DD');
  const start = /^\d{2}:\d{2}$/.test(String(raw && raw.start)) ? String(raw.start) : '09:00';
  const end = /^\d{2}:\d{2}$/.test(String(raw && raw.end)) ? String(raw.end) : '11:00';
  return {
    id: cleanStr(raw && raw.id, 40) || newId(),
    course,
    date: ymd(date),
    start,
    end,
    location: cleanStr(raw && raw.location, 60),
    seat: cleanStr(raw && raw.seat, 20),
    type: cleanStr(raw && raw.type, 20) || '期末考试',
    note: cleanStr(raw && raw.note, 200),
    createdAt: Number(raw && raw.createdAt) || Date.now(),
    updatedAt: (now || new Date()).getTime()
  };
}

function sanitizeGrade(raw, now) {
  const course = cleanStr(raw && raw.course, 60);
  if (!course) throw new Error('请填写课程名称');
  const credit = Number(raw && raw.credit);
  if (!Number.isFinite(credit) || credit <= 0 || credit > 30) throw new Error('学分应为 0–30 的数字');
  const score = Number(raw && raw.score);
  if (!Number.isFinite(score) || score < 0 || score > 100) throw new Error('成绩应为 0–100 的数字');
  return {
    id: cleanStr(raw && raw.id, 40) || newId(),
    course,
    credit: Math.round(credit * 10) / 10,
    score: Math.round(score * 10) / 10,
    term: cleanStr(raw && raw.term, 40),
    type: cleanStr(raw && raw.type, 20) || '必修',
    note: cleanStr(raw && raw.note, 200),
    createdAt: Number(raw && raw.createdAt) || Date.now(),
    updatedAt: (now || new Date()).getTime()
  };
}

function sanitizePrompt(raw, now) {
  const title = cleanStr(raw && raw.title, 60);
  const content = cleanStr(raw && raw.content, 1500);
  if (!title) throw new Error('请填写提示词名称');
  if (!content) throw new Error('请填写提示词内容');
  return {
    id: cleanStr(raw && raw.id, 40) || newId(),
    title,
    content,
    category: cleanStr(raw && raw.category, 20) || '自定义',
    createdAt: Number(raw && raw.createdAt) || Date.now(),
    updatedAt: (now || new Date()).getTime()
  };
}

/** 百分制成绩 → 4.0 绩点（国内高校常见的分段换算） */
const GPA_TABLE = [
  [90, 4.0], [85, 3.7], [82, 3.3], [78, 3.0], [75, 2.7],
  [72, 2.3], [68, 2.0], [64, 1.5], [60, 1.0], [0, 0]
];
function scoreToGpa(score) {
  for (const [min, gpa] of GPA_TABLE) if (score >= min) return gpa;
  return 0;
}

/* —— 演示数据：只给演示账号 / 未登录访客，首启时按当前日期生成 —— */

function seedExams(now) {
  const base = startOfDay(now || new Date());
  const raw = [
    { course: '数据结构', offset: 18, start: '09:00', end: '11:00', location: '信息楼 A301', seat: '12', type: '期末考试' },
    { course: '大学英语（三）', offset: 21, start: '14:00', end: '16:00', location: '外语楼 204', seat: '08', type: '期末考试' },
    { course: '计算机网络', offset: 24, start: '09:00', end: '11:00', location: '信息楼 A305', seat: '21', type: '期末考试' },
    { course: '操作系统', offset: 32, start: '14:00', end: '16:00', location: '信息楼 A201', seat: '05', type: '期末考试' },
    { course: '高等数学（下）', offset: 35, start: '09:00', end: '11:00', location: '教一 101', seat: '30', type: '期末考试' }
  ];
  return raw.map((e, i) => sanitizeExam({
    ...e,
    date: ymd(addDays(base, e.offset)),
    id: `demo-e${i + 1}`
  }, now));
}

function seedGrades(termName) {
  const raw = [
    { course: '数据结构', credit: 4, score: 92, type: '必修' },
    { course: '计算机网络', credit: 3.5, score: 88, type: '必修' },
    { course: '操作系统', credit: 3.5, score: 85, type: '必修' },
    { course: '高等数学（下）', credit: 5, score: 79, type: '必修' },
    { course: '大学英语（三）', credit: 3, score: 83, type: '必修' },
    { course: '体育（羽毛球）', credit: 1, score: 90, type: '必修' },
    { course: '形势与政策', credit: 2, score: 86, type: '必修' },
    { course: '大学生心理健康教育', credit: 2, score: 91, type: '必修' }
  ];
  return raw.map((g, i) => sanitizeGrade({
    ...g,
    term: termName || '',
    id: `demo-g${i + 1}`
  }));
}

function seedPrompts() {
  const raw = [
    { title: '查这周课表', category: '学习安排', content: '这周有什么课？按星期把时间、地点和教师列出来。' },
    { title: '整理今日安排', category: '学习安排', content: '结合我的课表和待办，整理今天剩下的时间怎么安排，先做紧急的。' },
    { title: '记一个待办', category: '学习安排', content: '记一下，{时间}{要做的事}，归到{课程}。' },
    { title: '复习知识点', category: '复习', content: '帮我复习{课程}的知识点。先用问题考我，我回答之后再给答案和易错点。' },
    { title: '手册条款查询', category: '校园事务', content: '《学生手册》里关于{事项}是怎么规定的？请给出原文页码和办理流程。' },
    { title: '办事材料清单', category: '校园事务', content: '补办学生证需要哪些材料？分别去哪里办理、要多久？' }
  ];
  return raw.map((p, i) => sanitizePrompt({ ...p, id: `demo-p${i + 1}` }));
}

function seedEvents(now) {
  const base = startOfDay(now || new Date());
  const samples = [
    ['这周有什么课？', 'tool', 'schedule'],
    ['今天有什么安排', 'tool', 'today'],
    ['我有哪些待办', 'tool', 'todos'],
    ['记一下，周五下午三点前交实验报告', 'tool', 'todo-created'],
    ['国家励志奖学金怎么申请？', 'kb', 'kb'],
    ['宿舍可以养宠物吗？', 'kb', 'kb'],
    ['记个知识点：TCP 三次握手为什么不是两次', 'tool', 'knowledge-created'],
    ['补办学生证需要哪些材料？', 'kb', 'kb'],
    ['下周三的课在哪上', 'tool', 'schedule'],
    ['最近有什么考试', 'tool', 'exams']
  ];
  const counts = [4, 2, 5, 0, 3, 6, 2, 4, 1, 5, 3, 2, 6, 4];
  const out = [];
  for (let i = 0; i < counts.length; i++) {
    const day = addDays(base, -(counts.length - 1 - i));
    for (let j = 0; j < counts[i]; j++) {
      const [question, mode, tool] = samples[(i * 3 + j) % samples.length];
      out.push({ at: day.getTime() + (8 + j) * 3600000, mode, tool, question });
    }
  }
  return out;
}

function seedCourses(term) {
  const raw = [
    { title: '高等数学（下）', teacher: '李明', location: '教一 101', weekday: 1, periods: [3, 4], weeks: '1-16' },
    { title: '数据结构', teacher: '陈红', location: '信息楼 A305', weekday: 1, periods: [1, 2], weeks: '1-16' },
    { title: '大学英语（三）', teacher: 'Emily', location: '外语楼 204', weekday: 2, periods: [1, 2], weeks: '1-16' },
    { title: '计算机网络', teacher: '王强', location: '信息楼 A305', weekday: 2, periods: [3, 4], weeks: '1-16' },
    { title: '数据结构', teacher: '陈红', location: '信息楼 B203', weekday: 3, periods: [3, 4], weeks: '1-16' },
    { title: '操作系统', teacher: '赵敏', location: '信息楼 A201', weekday: 3, periods: [1, 2], weeks: '1-16' },
    { title: '形势与政策', teacher: '孙涛', location: '教三 102', weekday: 3, periods: [7, 8], weeks: '9-16' },
    { title: '计算机网络', teacher: '王强', location: '信息楼 A305', weekday: 4, periods: [1, 2], weeks: '1-16' },
    { title: '大学英语（三）', teacher: 'Emily', location: '外语楼 204', weekday: 4, periods: [3, 4], weeks: '1-16' },
    { title: '体育（羽毛球）', teacher: '刘洋', location: '体育馆', weekday: 4, periods: [5, 6], weeks: '1-16' },
    { title: '高等数学（下）', teacher: '李明', location: '教一 101', weekday: 5, periods: [1, 2], weeks: '1-16' },
    { title: '操作系统', teacher: '赵敏', location: '信息楼 A201', weekday: 5, periods: [3, 4], weeks: '1-16' },
    { title: '大学生心理健康教育', teacher: '周雅', location: '教二 305', weekday: 5, periods: [5, 6], weeks: '1-8' }
  ];
  return raw.map((c, i) => sanitizeCourse({ ...c, id: `demo-c${i + 1}` }, term, `demo-c${i + 1}`));
}

function seedTodos(now) {
  const at = (dayOffset, hh, mm) => {
    const d = addDays(startOfDay(now), dayOffset);
    return toLocalStamp(new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm));
  };
  const raw = [
    { title: '复习《计算机网络》第三章：数据链路层', dueAt: at(0, 21, 0), course: '计算机网络', priority: 'normal' },
    { title: '提交《数据结构》课程设计报告（含源码压缩包）', dueAt: at(1, 23, 59), course: '数据结构', priority: 'high' },
    { title: '完成《大学英语》Unit 6 写作练习', dueAt: at(2, 20, 0), course: '大学英语（三）', priority: 'normal' },
    { title: '国家励志奖学金申请材料交到学院学工办', dueAt: at(4, 17, 0), priority: 'high', note: '依据《学生手册》P150：申请表、困难认定、成绩单、个人申请' },
    { title: '高等数学第三章习题（3.1–3.4）', dueAt: at(-1, 22, 0), course: '高等数学（下）', priority: 'normal' },
    { title: '加入学习小组并领取实验分组表', dueAt: at(-2, 18, 0), course: '操作系统', priority: 'normal', done: true }
  ];
  return raw.map((t, i) => sanitizeTodo({ ...t, id: `demo-t${i + 1}` }, now));
}

function seedKnowledge(now) {
  const base = [
    {
      title: '哈希表处理冲突的两种常用方法',
      content: '1. 开放定址法：冲突时按探测序列找下一个空位（线性探测、二次探测）。\n2. 链地址法：每个桶挂一条链表（或红黑树），冲突元素挂在同一条链上。\n装载因子 α = 元素数 / 桶数，α 越大冲突越多；一般 α 超过 0.75 就要扩容。',
      category: '数据结构'
    },
    {
      title: 'TCP 三次握手为什么不是两次',
      content: '两次握手无法确认客户端的接收能力和服务端的发送能力同时正常：\n· 第一次：客户端能发、服务端能收\n· 第二次：服务端能发、客户端能收\n· 第三次：服务端确认客户端确实收到了自己的 SYN+ACK\n另外，两次握手还会让历史重复连接请求直接建立连接，造成资源浪费。',
      category: '计算机网络'
    },
    {
      title: '进程与线程的区别',
      content: '进程是资源分配的基本单位，线程是 CPU 调度的基本单位。\n同一进程内的线程共享地址空间、全局变量和文件描述符，但各自有独立的栈和寄存器；进程之间相互隔离，通信要走 IPC（管道、消息队列、共享内存、socket）。',
      category: '操作系统'
    },
    {
      title: '极限存在的两个准则',
      content: '1. 夹逼准则：若 g(x) ≤ f(x) ≤ h(x)，且 lim g = lim h = A，则 lim f = A。\n2. 单调有界准则：单调递增且有上界（或单调递减且有下界）的数列必有极限。\n常用来证明递推数列收敛。',
      category: '高等数学（下）'
    },
    {
      title: '费曼学习法四步',
      content: '① 选定概念，写在纸的最上面；\n② 假装讲给一个完全不懂的人听，用最朴素的语言；\n③ 卡壳的地方就是知识漏洞，回到教材补齐；\n④ 用自己的话简化、类比，直到能一句话说清。',
      category: '学习方法'
    }
  ];
  return base.map((k, i) => ({
    id: `demo-k${i + 1}`,
    title: k.title,
    content: k.content,
    category: k.category,
    tags: [],
    reviews: i < 2 ? [{ at: Date.now() - 86400000 * (i + 1), quality: 1 }] : [],
    nextReviewAt: i < 2 ? ymd(addDays(now, i === 0 ? 0 : 2)) : ymd(addDays(now, 1)),
    createdAt: Date.now() - 86400000 * (10 - i),
    updatedAt: Date.now() - 86400000 * (5 - i)
  }));
}

const REVIEW_INTERVALS = [1, 3, 7, 15, 30, 60];

/* ========================================================================== *
 *  6. Workbench
 * ========================================================================== */

class Workbench {
  constructor(root) {
    this.root = root;
    this.file = path.join(root, 'data', 'workbench.json');
    this.state = this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.users || typeof parsed.users !== 'object') {
        return { version: 1, users: {} };
      }
      return parsed;
    } catch (_) {
      return { version: 1, users: {} };
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const body = JSON.stringify(this.state, null, 2);
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (_) {
      fs.writeFileSync(this.file, body, 'utf8');
    }
  }

  _record(key, demo, now) {
    const k = String(key || 'guest');
    let rec = this.state.users[k];
    if (!rec || !Array.isArray(rec.courses)) {
      const term = defaultTerm(now);
      rec = {
        term,
        courses: demo ? seedCourses(term) : [],
        todos: demo ? seedTodos(now || new Date()) : [],
        knowledge: demo ? seedKnowledge(now || new Date()) : [],
        exams: demo ? seedExams(now) : [],
        grades: demo ? seedGrades(term.name) : [],
        prompts: seedPrompts(),
        events: demo ? seedEvents(now) : [],
        settings: { remind: true },
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      this.state.users[k] = rec;
      this._save();
    }
    let changed = false;
    if (!rec.term || !rec.term.startDate) { rec.term = defaultTerm(now); changed = true; }
    if (!Array.isArray(rec.todos)) { rec.todos = []; changed = true; }
    if (!Array.isArray(rec.knowledge)) { rec.knowledge = []; changed = true; }
    // 旧版本数据文件没有这些字段：按用户类型补齐
    if (!Array.isArray(rec.exams)) { rec.exams = demo ? seedExams(now) : []; changed = true; }
    if (!Array.isArray(rec.grades)) { rec.grades = demo ? seedGrades(rec.term.name) : []; changed = true; }
    if (!Array.isArray(rec.prompts)) { rec.prompts = seedPrompts(); changed = true; }
    if (!Array.isArray(rec.events)) { rec.events = demo ? seedEvents(now) : []; changed = true; }
    if (!rec.settings) { rec.settings = { remind: true }; changed = true; }
    if (changed) this._save();
    return rec;
  }

  reset(key, demo, now) {
    const k = String(key || 'guest');
    const term = defaultTerm(now);
    this.state.users[k] = {
      term,
      courses: demo ? seedCourses(term) : [],
      todos: demo ? seedTodos(now || new Date()) : [],
      knowledge: demo ? seedKnowledge(now || new Date()) : [],
      exams: demo ? seedExams(now) : [],
      grades: demo ? seedGrades(term.name) : [],
      prompts: seedPrompts(),
      events: demo ? seedEvents(now) : [],
      settings: { remind: true },
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    this._save();
    return this.summary(k, demo, now);
  }

  /* ——— 学期 ——— */

  updateTerm(key, demo, patch, now) {
    const rec = this._record(key, demo, now);
    if (patch.name != null) rec.term.name = cleanStr(patch.name, 60) || rec.term.name;
    if (patch.startDate) {
      const d = parseYmd(patch.startDate);
      if (!d) throw new Error('开学日期格式应为 YYYY-MM-DD');
      rec.term.startDate = ymd(mondayOnOrBefore(d));
    }
    if (patch.weeks != null) {
      const w = Number(patch.weeks);
      if (!Number.isInteger(w) || w < 1 || w > 30) throw new Error('总周数应为 1-30');
      rec.term.weeks = w;
    }
    rec.term.updatedAt = Date.now();
    rec.updatedAt = Date.now();
    this._save();
    return rec.term;
  }

  /* ——— 课表 ——— */

  _weekNo(rec, now) {
    return weekOfDate(rec.term, now || new Date());
  }

  week(key, demo, weekNo, now) {
    const rec = this._record(key, demo, now);
    const cur = this._weekNo(rec, now);
    const total = rec.term.weeks || 18;
    let w = Number(weekNo);
    if (!Number.isInteger(w) || w < 1) w = cur.week || 1;
    w = Math.max(1, Math.min(total, w));
    const monday = mondayOfWeek(rec.term, w);
    const today = startOfDay(now || new Date());
    const days = [];
    for (let wd = 1; wd <= 7; wd++) {
      const date = addDays(monday, wd - 1);
      const list = rec.courses
        .filter((c) => c.weekday === wd && expandWeeks(c.weeks).includes(w))
        .sort((a, b) => a.periods[0] - b.periods[0] || a.title.localeCompare(b.title, 'zh'))
        .map((c) => this._courseView(c, rec.term));
      days.push({
        weekday: wd,
        name: WEEKDAYS[wd],
        date: ymd(date),
        dateLabel: `${date.getMonth() + 1}/${date.getDate()}`,
        isToday: ymd(date) === ymd(today),
        courses: list
      });
    }
    const count = days.reduce((n, d) => n + d.courses.length, 0);
    return {
      week: w,
      totalWeeks: total,
      isCurrent: w === (cur.week || 0),
      beforeTerm: cur.before,
      afterTerm: cur.after,
      termName: rec.term.name,
      startDate: rec.term.startDate,
      days,
      count
    };
  }

  _courseView(c, term) {
    return {
      id: c.id,
      title: c.title,
      teacher: c.teacher,
      location: c.location,
      weekday: c.weekday,
      periods: c.periods,
      periodsLabel: periodsLabel(c.periods),
      time: periodRange(term, c.periods),
      weeks: c.weeks,
      color: c.color,
      note: c.note
    };
  }

  /** 全部课程（前端弹窗、课程归属下拉用） */
  courses(key, demo, now) {
    const rec = this._record(key, demo, now);
    return rec.courses
      .slice()
      .sort((a, b) => a.weekday - b.weekday || a.periods[0] - b.periods[0])
      .map((c) => this._courseView(c, rec.term));
  }

  saveCourse(key, demo, input, now) {
    const rec = this._record(key, demo, now);
    const course = sanitizeCourse(input, rec.term);
    const idx = rec.courses.findIndex((c) => c.id === course.id);
    if (idx >= 0) rec.courses[idx] = { ...course, id: rec.courses[idx].id };
    else rec.courses.push(course);
    rec.updatedAt = Date.now();
    this._save();
    return this._courseView(idx >= 0 ? rec.courses[idx] : course, rec.term);
  }

  deleteCourse(key, demo, id) {
    const rec = this._record(key, demo);
    const before = rec.courses.length;
    rec.courses = rec.courses.filter((c) => c.id !== id);
    rec.updatedAt = Date.now();
    this._save();
    return rec.courses.length !== before;
  }

  /** 文件 / AI 识别出的课程草稿：归一化 + 冲突检测（不落库） */
  previewCourses(key, demo, list, now) {
    const rec = this._record(key, demo, now);
    const rawList = Array.isArray(list) ? list : [];
    const courses = [];
    const rejected = [];

    rawList.forEach((raw, i) => {
      try {
        const course = sanitizeCourse({
          title: raw && (raw.title || raw.course),
          weekday: normalizeImportWeekday(raw && raw.weekday),
          periods: normalizeImportPeriods(raw && raw.periods),
          weeks: normalizeImportWeeks(raw && raw.weeks, rec.term),
          location: raw && raw.location,
          teacher: raw && raw.teacher,
          note: raw && raw.note
        }, rec.term, `file-${Date.now()}-${i}`);
        courses.push(course);
      } catch (e) {
        rejected.push({ row: i + 1, reason: e.message });
      }
    });

    const conflicts = [];
    for (let i = 0; i < courses.length; i++) {
      for (let j = i + 1; j < courses.length; j++) {
        const a = courses[i];
        const b = courses[j];
        if (a.weekday !== b.weekday) continue;
        if (!a.periods.some((p) => b.periods.includes(p))) continue;
        const aw = new Set(expandWeeks(a.weeks));
        const overlap = expandWeeks(b.weeks).filter((w) => aw.has(w));
        if (overlap.length) {
          conflicts.push(`「${a.title}」与「${b.title}」在${WEEKDAYS[a.weekday]}第 ${a.periods.join(',')} / ${b.periods.join(',')} 节重叠（第 ${overlap.slice(0, 4).join(',')} 周）`);
        }
      }
    }

    return { courses, rejected, conflicts, total: courses.length };
  }

  importPreview(key, demo, text, termPatch) {
    const rec = this._record(key, demo);
    const term = termPatch ? { ...rec.term, ...termPatch } : rec.term;
    const result = parseScheduleText(text, term);
    return {
      ...result,
      total: result.courses.length,
      term: rec.term
    };
  }

  importCommit(key, demo, courses, replace, now) {
    const rec = this._record(key, demo, now);
    const list = Array.isArray(courses) ? courses : [];
    if (!list.length) throw new Error('没有可导入的课程');
    const cleaned = list.map((c, i) => sanitizeCourse({ ...c, id: undefined }, rec.term, `imp-${Date.now()}-${i}`));
    rec.courses = replace ? cleaned : [...rec.courses, ...cleaned];
    rec.updatedAt = Date.now();
    this._save();
    return { imported: cleaned.length, total: rec.courses.length };
  }

  /* ——— 待办 ——— */

  _todoView(t, now) {
    const due = parseDueAt(t.dueAt);
    const base = now || new Date();
    const today = startOfDay(base);
    const day = due ? startOfDay(due) : today;
    const diff = Math.round((day - today) / 86400000);
    const overdue = !t.done && due && due.getTime() < base.getTime();
    return {
      id: t.id,
      title: t.title,
      dueAt: t.dueAt,
      dueLabel: due ? dueLabel(due, base) : t.dueAt,
      date: due ? ymd(due) : '',
      time: due ? `${pad2(due.getHours())}:${pad2(due.getMinutes())}` : '',
      diff,
      done: Boolean(t.done),
      overdue: Boolean(overdue),
      dueToday: diff === 0,
      course: t.course || '',
      priority: t.priority || 'normal',
      note: t.note || ''
    };
  }

  listTodos(key, demo, now, filter) {
    const rec = this._record(key, demo, now);
    const base = now || new Date();
    const views = rec.todos.map((t) => this._todoView(t, base));
    const open = views.filter((t) => !t.done).sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    const done = views.filter((t) => t.done).sort((a, b) => b.dueAt.localeCompare(a.dueAt));

    const buckets = {
      overdue: open.filter((t) => t.overdue),
      today: open.filter((t) => !t.overdue && t.diff === 0),
      tomorrow: open.filter((t) => t.diff === 1),
      week: open.filter((t) => t.diff >= 2 && t.diff <= 6),
      later: open.filter((t) => t.diff >= 7 || t.diff < 0)
    };
    // 「之后」里不应该混进逾期
    buckets.later = buckets.later.filter((t) => !t.overdue);

    const groups = [
      { key: 'overdue', label: '已逾期', items: buckets.overdue },
      { key: 'today', label: '今天', items: buckets.today },
      { key: 'tomorrow', label: '明天', items: buckets.tomorrow },
      { key: 'week', label: '本周内', items: buckets.week },
      { key: 'later', label: '之后', items: buckets.later },
      { key: 'done', label: '已完成', items: done.slice(0, 8) }
    ].filter((g) => g.items.length);

    let result = { groups, open: open.length, done: done.length, total: views.length, filter: filter || 'open' };
    if (filter === 'open') result = { ...result, groups: groups.filter((g) => g.key !== 'done') };
    if (filter === 'done') result = { ...result, groups: [{ key: 'done', label: '已完成', items: done }], open: 0 };
    return result;
  }

  addTodo(key, demo, input, now) {
    const rec = this._record(key, demo, now);
    const todo = sanitizeTodo(input, now);
    rec.todos.push(todo);
    rec.updatedAt = Date.now();
    this._save();
    return this._todoView(todo, now);
  }

  updateTodo(key, demo, id, patch, now) {
    const rec = this._record(key, demo, now);
    const todo = rec.todos.find((t) => t.id === id);
    if (!todo) throw new Error('待办不存在');
    if (patch.title != null) {
      const title = cleanStr(patch.title, 100);
      if (!title) throw new Error('待办内容不能为空');
      todo.title = title;
    }
    if (patch.dueAt != null) {
      const due = parseDueAt(patch.dueAt);
      if (!due) throw new Error('截止时间无效');
      todo.dueAt = toLocalStamp(due);
    }
    if (typeof patch.done === 'boolean') todo.done = patch.done;
    if (patch.priority != null) todo.priority = patch.priority === 'high' ? 'high' : 'normal';
    if (patch.course != null) todo.course = cleanStr(patch.course, 60);
    if (patch.note != null) todo.note = cleanStr(patch.note, 300);
    todo.updatedAt = Date.now();
    rec.updatedAt = Date.now();
    this._save();
    return this._todoView(todo, now);
  }

  deleteTodo(key, demo, id) {
    const rec = this._record(key, demo);
    const before = rec.todos.length;
    rec.todos = rec.todos.filter((t) => t.id !== id);
    rec.updatedAt = Date.now();
    this._save();
    return rec.todos.length !== before;
  }

  parseTodo(key, demo, text, now) {
    const rec = this._record(key, demo, now);
    return parseTodoText(text, now || new Date(), rec.courses);
  }

  /* ——— 知识点 ——— */

  _knowledgeView(k, now) {
    const next = k.nextReviewAt || '';
    const due = next ? next <= ymd(now || new Date()) : true;
    return {
      id: k.id,
      title: k.title,
      content: k.content,
      category: k.category || '',
      tags: k.tags || [],
      reviews: (k.reviews || []).length,
      nextReviewAt: next,
      dueReview: due,
      createdAt: k.createdAt,
      updatedAt: k.updatedAt
    };
  }

  listKnowledge(key, demo, now, opts) {
    const rec = this._record(key, demo, now);
    const options = opts || {};
    const q = cleanStr(options.q, 60).toLowerCase();
    let entries = rec.knowledge.map((k) => this._knowledgeView(k, now));
    if (options.category) entries = entries.filter((k) => k.category === options.category);
    if (q) {
      entries = entries.filter((k) =>
        `${k.title} ${k.content} ${k.category}`.toLowerCase().includes(q));
    }
    if (options.dueOnly) entries = entries.filter((k) => k.dueReview);
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    const categories = [...new Set(rec.knowledge.map((k) => k.category).filter(Boolean))];
    return {
      entries: options.limit ? entries.slice(0, options.limit) : entries,
      total: entries.length,
      all: rec.knowledge.length,
      categories,
      due: rec.knowledge.filter((k) => (k.nextReviewAt || '') <= ymd(now || new Date())).length
    };
  }

  addKnowledge(key, demo, input, now) {
    const rec = this._record(key, demo, now);
    const parsed = parseKnowledgeText(input.text || `${input.title || ''}：${input.content || ''}`, rec.courses);
    const title = cleanStr(input.title, 80) || (parsed && parsed.title) || '';
    const content = cleanStr(input.content, 2000) || (parsed && parsed.content) || '';
    if (!title) throw new Error('请填写知识点标题');
    if (!content) throw new Error('请填写知识点内容');
    const subject = input.subject != null ? cleanStr(input.subject, 30) : (parsed ? parsed.subject : '');
    const category = matchCategory(`${title}\n${content}`, subject, rec.courses);

    const keyOf = (s) => s.replace(/\s+/g, '').toLowerCase();
    const existing = rec.knowledge.find((k) => keyOf(k.title) === keyOf(title));
    const base = now || new Date();
    if (existing) {
      existing.title = title;
      existing.content = content;
      existing.category = category;
      existing.updatedAt = Date.now();
      this._save();
      return { entry: this._knowledgeView(existing, base), updatedExisting: true };
    }
    const entry = {
      id: newId(),
      title,
      content,
      category,
      tags: Array.isArray(input.tags) ? input.tags.map((t) => cleanStr(t, 20)).filter(Boolean).slice(0, 6) : [],
      reviews: [],
      nextReviewAt: ymd(base),
      createdAt: Date.now(),
      updatedAt: Date.now()
    };
    rec.knowledge.push(entry);
    rec.updatedAt = Date.now();
    this._save();
    return { entry: this._knowledgeView(entry, base), updatedExisting: false };
  }

  updateKnowledge(key, demo, id, patch, now) {
    const rec = this._record(key, demo, now);
    const entry = rec.knowledge.find((k) => k.id === id);
    if (!entry) throw new Error('知识点不存在');
    if (patch.title != null) {
      const title = cleanStr(patch.title, 80);
      if (!title) throw new Error('标题不能为空');
      entry.title = title;
    }
    if (patch.content != null) {
      const content = cleanStr(patch.content, 2000);
      if (!content) throw new Error('内容不能为空');
      entry.content = content;
    }
    if (patch.subject != null || patch.category != null) {
      const subject = patch.subject != null ? patch.subject : patch.category;
      entry.category = matchCategory(`${entry.title}\n${entry.content}`, subject, rec.courses);
    }
    entry.updatedAt = Date.now();
    rec.updatedAt = Date.now();
    this._save();
    return this._knowledgeView(entry, now);
  }

  deleteKnowledge(key, demo, id) {
    const rec = this._record(key, demo);
    const before = rec.knowledge.length;
    rec.knowledge = rec.knowledge.filter((k) => k.id !== id);
    rec.updatedAt = Date.now();
    this._save();
    return rec.knowledge.length !== before;
  }

  reviewKnowledge(key, demo, id, quality, now) {
    const rec = this._record(key, demo, now);
    const entry = rec.knowledge.find((k) => k.id === id);
    if (!entry) throw new Error('知识点不存在');
    const q = quality === 0 ? 0 : quality === 2 ? 2 : 1;
    entry.reviews = Array.isArray(entry.reviews) ? entry.reviews : [];
    entry.reviews.push({ at: Date.now(), quality: q });
    let days;
    if (q === 0) days = 1;
    else if (q === 2) days = REVIEW_INTERVALS[Math.min(entry.reviews.length + 2, REVIEW_INTERVALS.length - 1)];
    else days = REVIEW_INTERVALS[Math.min(entry.reviews.length - 1, REVIEW_INTERVALS.length - 1)];
    const base = now || new Date();
    entry.nextReviewAt = ymd(addDays(base, days));
    entry.updatedAt = Date.now();
    rec.updatedAt = Date.now();
    this._save();
    return this._knowledgeView(entry, base);
  }

  /* ——— 考试 ——— */

  _examView(e, now) {
    const base = now || new Date();
    const date = parseYmd(e.date) || startOfDay(base);
    const [sh, sm] = String(e.start || '09:00').split(':').map(Number);
    const [eh, em] = String(e.end || '11:00').split(':').map(Number);
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), sh || 0, sm || 0);
    const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), eh || 0, em || 0);
    const daysLeft = Math.ceil((startOfDay(date) - startOfDay(base)) / 86400000);
    const past = end.getTime() < base.getTime();
    return {
      id: e.id,
      course: e.course,
      date: e.date,
      start: e.start,
      end: e.end,
      timeLabel: `${e.start || ''}-${e.end || ''}`,
      dateLabel: `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日（${WEEKDAYS[weekdayOf(date)]}）`,
      location: e.location || '',
      seat: e.seat || '',
      type: e.type || '考试',
      note: e.note || '',
      daysLeft,
      past,
      status: past ? 'past' : daysLeft === 0 ? 'today' : daysLeft === 1 ? 'tomorrow' : daysLeft <= 7 ? 'soon' : 'future'
    };
  }

  listExams(key, demo, now) {
    const rec = this._record(key, demo, now);
    const base = now || new Date();
    const entries = rec.exams
      .map((e) => this._examView(e, base))
      .sort((a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`));
    const upcoming = entries.filter((e) => !e.past);
    const past = entries.filter((e) => e.past).slice().reverse();
    return { entries, upcoming, past, next: upcoming[0] || null, total: entries.length };
  }

  saveExam(key, demo, input, now) {
    const rec = this._record(key, demo, now);
    const exam = sanitizeExam(input, now);
    const idx = rec.exams.findIndex((e) => e.id === exam.id);
    if (idx >= 0) rec.exams[idx] = { ...exam, id: rec.exams[idx].id };
    else rec.exams.push(exam);
    rec.updatedAt = Date.now();
    this._save();
    return this._examView(idx >= 0 ? rec.exams[idx] : exam, now);
  }

  deleteExam(key, demo, id) {
    const rec = this._record(key, demo);
    const before = rec.exams.length;
    rec.exams = rec.exams.filter((e) => e.id !== id);
    rec.updatedAt = Date.now();
    this._save();
    return rec.exams.length !== before;
  }

  /* ——— 成绩 ——— */

  grades(key, demo, now, term) {
    const rec = this._record(key, demo, now);
    const terms = [...new Set(rec.grades.map((g) => g.term).filter(Boolean))].sort().reverse();
    let list = rec.grades.slice();
    if (term) list = list.filter((g) => g.term === term);
    const entries = list
      .map((g) => ({ ...g, gpa: scoreToGpa(g.score) }))
      .sort((a, b) => (a.term === b.term ? b.score - a.score : a.term < b.term ? 1 : -1));
    const credits = entries.reduce((n, g) => n + g.credit, 0);
    const weightedScore = entries.reduce((n, g) => n + g.score * g.credit, 0);
    const weightedGpa = entries.reduce((n, g) => n + g.gpa * g.credit, 0);
    return {
      entries,
      terms,
      term: term || '',
      summary: {
        count: entries.length,
        credits: Math.round(credits * 10) / 10,
        avgScore: credits ? Math.round((weightedScore / credits) * 10) / 10 : null,
        gpa: credits ? Math.round((weightedGpa / credits) * 100) / 100 : null,
        maxGpa: 4,
        passRate: entries.length ? Math.round((entries.filter((g) => g.score >= 60).length / entries.length) * 100) : null
      }
    };
  }

  saveGrade(key, demo, input, now) {
    const rec = this._record(key, demo, now);
    const grade = sanitizeGrade(input, now);
    const idx = rec.grades.findIndex((g) => g.id === grade.id);
    if (idx >= 0) rec.grades[idx] = { ...grade, id: rec.grades[idx].id };
    else rec.grades.push(grade);
    rec.updatedAt = Date.now();
    this._save();
    return { ...(idx >= 0 ? rec.grades[idx] : grade), gpa: scoreToGpa((idx >= 0 ? rec.grades[idx] : grade).score) };
  }

  deleteGrade(key, demo, id) {
    const rec = this._record(key, demo);
    const before = rec.grades.length;
    rec.grades = rec.grades.filter((g) => g.id !== id);
    rec.updatedAt = Date.now();
    this._save();
    return rec.grades.length !== before;
  }

  /* ——— 提示词模板 ——— */

  listPrompts(key, demo) {
    const rec = this._record(key, demo);
    const order = ['学习安排', '复习', '校园事务', '自定义'];
    const rank = (c) => {
      const i = order.indexOf(c);
      return i < 0 ? 99 : i;
    };
    const entries = rec.prompts
      .slice()
      .sort((a, b) => rank(a.category) - rank(b.category) || a.createdAt - b.createdAt);
    return { entries, categories: [...new Set(entries.map((p) => p.category).filter(Boolean))], total: entries.length };
  }

  savePrompt(key, demo, input, now) {
    const rec = this._record(key, demo, now);
    const prompt = sanitizePrompt(input, now);
    const idx = rec.prompts.findIndex((p) => p.id === prompt.id);
    if (idx >= 0) rec.prompts[idx] = { ...prompt, id: rec.prompts[idx].id };
    else rec.prompts.push(prompt);
    rec.updatedAt = Date.now();
    this._save();
    return idx >= 0 ? rec.prompts[idx] : prompt;
  }

  deletePrompt(key, demo, id) {
    const rec = this._record(key, demo);
    const before = rec.prompts.length;
    rec.prompts = rec.prompts.filter((p) => p.id !== id);
    rec.updatedAt = Date.now();
    this._save();
    return rec.prompts.length !== before;
  }

  /* ——— 用量统计 ——— */

  ensure(key, demo, now) { return this._record(key, demo, now); }

  logEvent(key, evt) {
    const k = String(key || 'guest');
    const rec = this.state.users[k];
    if (!rec) return;
    if (!Array.isArray(rec.events)) rec.events = [];
    rec.events.push({
      at: Date.now(),
      mode: String((evt && evt.mode) || 'none').slice(0, 20),
      tool: String((evt && evt.tool) || '').slice(0, 40),
      question: String((evt && evt.question) || '').slice(0, 200)
    });
    if (rec.events.length > 1500) rec.events = rec.events.slice(-1500);
    this._save();
  }

  usage(key, demo, now, windowDays) {
    const rec = this._record(key, demo, now);
    const base = now || new Date();
    const total = Math.max(1, Math.min(90, Number(windowDays) || 14));
    const windowStart = addDays(startOfDay(base), -(total - 1));
    const events = (rec.events || []).filter((e) => Number(e.at) >= windowStart.getTime());

    const groupOf = (tool) => {
      if (tool === 'schedule') return '课表';
      if (tool === 'today') return '今日日程';
      if (['todos', 'todo-created', 'todo-need-time'].includes(tool)) return '待办';
      if (['knowledge', 'knowledge-created'].includes(tool)) return '知识点';
      if (tool === 'exams') return '考试';
      if (tool === 'grades') return '成绩';
      if (tool === 'kb' || tool === 'fulltext') return '手册检索';
      if (tool === 'ai') return 'AI 回答';
      return '其他';
    };

    const dayMap = new Map();
    for (let i = 0; i < total; i++) {
      const d = addDays(windowStart, i);
      dayMap.set(ymd(d), {
        date: ymd(d),
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        weekday: WEEKDAYS[weekdayOf(d)],
        count: 0
      });
    }

    const toolCounts = new Map();
    let hit = 0;
    for (const e of events) {
      const day = dayMap.get(ymd(new Date(Number(e.at))));
      if (day) day.count++;
      const label = groupOf(e.tool || e.mode);
      toolCounts.set(label, (toolCounts.get(label) || 0) + 1);
      if (e.mode !== 'none') hit++;
    }

    const days = [...dayMap.values()];
    const startToday = startOfDay(base).getTime();
    const startWeek = startOfDay(addDays(base, -6)).getTime();
    const startMonth = startOfDay(addDays(base, -29)).getTime();
    const all = rec.events || [];
    const totals = {
      today: all.filter((e) => Number(e.at) >= startToday).length,
      week: all.filter((e) => Number(e.at) >= startWeek).length,
      month: all.filter((e) => Number(e.at) >= startMonth).length,
      all: all.length,
      inWindow: events.length
    };

    const qMap = new Map();
    for (const e of events) {
      const q = String(e.question || '').trim();
      if (!q) continue;
      qMap.set(q, (qMap.get(q) || 0) + 1);
    }

    return {
      window: total,
      days,
      max: Math.max(1, ...days.map((d) => d.count)),
      totals,
      hitRate: events.length ? Math.round((hit / events.length) * 100) : 0,
      tools: [...toolCounts.entries()]
        .map(([label, count]) => ({ label, count, pct: events.length ? Math.round((count / events.length) * 100) : 0 }))
        .sort((a, b) => b.count - a.count),
      topQuestions: [...qMap.entries()]
        .map(([question, count]) => ({ question, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5)
    };
  }

  clearLearning(key, demo, now) {
    const rec = this._record(key, demo, now);
    rec.courses = [];
    rec.todos = [];
    rec.knowledge = [];
    rec.exams = [];
    rec.grades = [];
    rec.events = [];
    rec.updatedAt = Date.now();
    this._save();
    return this.summary(key, demo, now);
  }

  exportData(key, demo, now) {
    const rec = this._record(key, demo, now);
    return {
      app: '晓问校园 · 学习工作台',
      exportedAt: new Date().toISOString(),
      term: rec.term,
      courses: rec.courses,
      todos: rec.todos,
      knowledge: rec.knowledge,
      exams: rec.exams,
      grades: rec.grades,
      prompts: rec.prompts
    };
  }

  /* ——— 汇总 / 今日 ——— */

  summary(key, demo, now) {
    const rec = this._record(key, demo, now);
    const base = now || new Date();
    const cur = this._weekNo(rec, base);
    const week = this.week(key, demo, cur.week || 1, base);
    const today = this.dayView(key, demo, base, base);
    const todos = this.listTodos(key, demo, base, 'open');
    const knowledge = this.listKnowledge(key, demo, base, {});
    const exams = this.listExams(key, demo, base);
    const grades = this.grades(key, demo, base, '');
    const events = rec.events || [];
    const startToday = startOfDay(base).getTime();
    const usageToday = events.filter((e) => Number(e.at) >= startToday).length;
    return {
      term: rec.term,
      week: week.week,
      totalWeeks: rec.term.weeks,
      weekLabel: `第 ${week.week} 周`,
      beforeTerm: cur.before,
      afterTerm: cur.after,
      date: ymd(base),
      dateLabel: `${base.getFullYear()}年${dateCn(base)}`,
      weekday: weekdayOf(base),
      weekdayName: WEEKDAYS[weekdayOf(base)],
      today,
      nextExam: exams.next,
      stats: {
        courses: rec.courses.length,
        todosOpen: todos.open,
        todosDone: todos.done,
        knowledge: knowledge.all,
        reviewDue: knowledge.due,
        todayCourses: today.courses.length,
        todayTodos: today.todos.filter((t) => !t.done).length,
        examsUpcoming: exams.upcoming.length,
        gpa: grades.summary.gpa,
        credits: grades.summary.credits,
        gradeCount: grades.summary.count,
        prompts: rec.prompts.length,
        usageToday
      }
    };
  }

  /** 某一天的安排（today 卡片 / 对话「今天有什么安排」共用） */
  dayView(key, demo, day, now) {
    const rec = this._record(key, demo, now);
    const date = startOfDay(day || now || new Date());
    const base = now || new Date();
    const wd = weekdayOf(date);
    const wk = weekOfDate(rec.term, date);
    const inTerm = wk.week >= 1 && !wk.after;
    const courses = inTerm
      ? rec.courses.filter((c) => c.weekday === wd && expandWeeks(c.weeks).includes(wk.week))
        .sort((a, b) => a.periods[0] - b.periods[0])
        .map((c) => {
          const view = this._courseView(c, rec.term);
          const range = periodRange(rec.term, c.periods);
          const [start] = range.split('-');
          const [end] = range.split('-').slice(-1);
          const nowMin = base.getHours() * 60 + base.getMinutes();
          const isToday = ymd(date) === ymd(base);
          view.state = !isToday ? 'future' : nowMin > minutesOf(end) ? 'done' : nowMin >= minutesOf(start) ? 'live' : 'soon';
          return view;
        })
      : [];
    const todos = rec.todos
      .map((t) => this._todoView(t, base))
      .filter((t) => !t.done && t.date <= ymd(date))
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    const reviewDue = this.listKnowledge(key, demo, base, { dueOnly: true });
    return {
      date: ymd(date),
      dateLabel: `${date.getFullYear()}年${dateCn(date)}`,
      shortDate: `${date.getMonth() + 1}月${date.getDate()}日`,
      weekday: wd,
      weekdayName: WEEKDAYS[wd],
      week: wk.week || 1,
      inTerm,
      termName: rec.term.name,
      courses,
      todos,
      reviewDue: reviewDue.entries.slice(0, 4),
      reviewCount: reviewDue.due
    };
  }

  today(key, demo, now) { return this.dayView(key, demo, now || new Date(), now); }

  /* ——— ICS 导出 ——— */

  ics(key, demo, type, now) {
    const rec = this._record(key, demo, now);
    const stamp = (d) => `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}T${pad2(d.getHours())}${pad2(d.getMinutes())}00`;
    const utc = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const esc = (v) => String(v || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');
    const lines = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Xiaowen Campus//学习工作台//ZH-CN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH'
    ];
    let filename = 'xiaowen-workbench.ics';

    if (type === 'todos') {
      filename = `晓问校园-待办-${ymd(now || new Date())}.ics`;
      for (const t of rec.todos.filter((x) => !x.done)) {
        const due = parseDueAt(t.dueAt);
        if (!due) continue;
        lines.push('BEGIN:VEVENT');
        lines.push(`UID:${t.id}@xiaowen-campus`);
        lines.push(`DTSTAMP:${utc(new Date())}`);
        lines.push(`DTSTART:${stamp(due)}`);
        lines.push(`DTEND:${stamp(new Date(due.getTime() + 30 * 60000))}`);
        lines.push(`SUMMARY:${esc(t.title)}`);
        if (t.note) lines.push(`DESCRIPTION:${esc(t.note)}`);
        if (t.course) lines.push(`CATEGORIES:${esc(t.course)}`);
        lines.push('END:VEVENT');
      }
    } else if (type === 'exams') {
      filename = `晓问校园-考试-${ymd(now || new Date())}.ics`;
      for (const e of rec.exams) {
        const date = parseYmd(e.date);
        if (!date) continue;
        const [sh, sm] = String(e.start || '09:00').split(':').map(Number);
        const [eh, em] = String(e.end || '11:00').split(':').map(Number);
        const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), sh || 0, sm || 0);
        const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), eh || 0, em || 0);
        lines.push('BEGIN:VEVENT');
        lines.push(`UID:${e.id}@xiaowen-campus`);
        lines.push(`DTSTAMP:${utc(new Date())}`);
        lines.push(`DTSTART:${stamp(start)}`);
        lines.push(`DTEND:${stamp(end)}`);
        lines.push(`SUMMARY:${esc(`${e.course} ${e.type || '考试'}`)}`);
        const desc = [e.seat ? `座位：${e.seat}` : '', e.note || ''].filter(Boolean).join('\n');
        if (desc) lines.push(`DESCRIPTION:${esc(desc)}`);
        if (e.location) lines.push(`LOCATION:${esc(e.location)}`);
        lines.push('END:VEVENT');
      }
    } else {
      filename = `晓问校园-课表-${ymd(now || new Date())}.ics`;
      const total = rec.term.weeks || 18;
      for (const c of rec.courses) {
        const range = periodRange(rec.term, c.periods);
        if (!range) continue;
        const [startHM, endHM] = range.split('-');
        for (const w of expandWeeks(c.weeks)) {
          if (w > total) continue;
          const date = addDays(mondayOfWeek(rec.term, w), c.weekday - 1);
          const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), ...startHM.split(':').map(Number));
          const end = new Date(date.getFullYear(), date.getMonth(), date.getDate(), ...endHM.split(':').map(Number));
          lines.push('BEGIN:VEVENT');
          lines.push(`UID:${c.id}-w${w}@xiaowen-campus`);
          lines.push(`DTSTAMP:${utc(new Date())}`);
          lines.push(`DTSTART:${stamp(start)}`);
          lines.push(`DTEND:${stamp(end)}`);
          lines.push(`SUMMARY:${esc(c.title)}`);
          const desc = [c.teacher ? `教师：${c.teacher}` : '', c.location ? `地点：${c.location}` : '', `第 ${w} 周 ${periodsLabel(c.periods)}`].filter(Boolean).join('\n');
          lines.push(`DESCRIPTION:${esc(desc)}`);
          if (c.location) lines.push(`LOCATION:${esc(c.location)}`);
          lines.push('END:VEVENT');
        }
      }
    }
    lines.push('END:VCALENDAR');
    return { filename, body: lines.join('\r\n') + '\r\n' };
  }

  /* ======================================================================== *
   *  7. 学习助理：把一句自然语言路由到工作台动作 / 查询
   * ======================================================================== */

  answer(question, key, demo, now) {
    const base = now || new Date();
    const q = String(question || '').trim();
    if (!q) return null;
    const s = q.replace(/\s+/g, '');

    // 手册类问题交给原有知识库，不要抢答
    if (/(学生手册|规定|办法|处分|违纪|作弊|奖学金|助学金|转专业|休学|宿舍|学生证|学籍|毕业|请假|旷课|入党|社团|医保|学费|入伍|兵役|申诉|第二课堂|学分认定|考试安排|补考|重修|成绩管理|成绩认定)/.test(s)) {
      return null;
    }

    const rec = this._record(key, demo, base);

    // ——— 记知识点 ———
    if (/记(?:一下|下|个|一个)?\s*(?:知识点|笔记)|知识点\s*[：:]|记录(?:一下)?\s*(?:这个)?\s*(?:概念|公式|定理)|归到/.test(s)) {
      const parsed = parseKnowledgeText(q, rec.courses);
      if (parsed && parsed.content && parsed.content.length >= 4) {
        const res = this.addKnowledge(key, demo, {
          title: parsed.title,
          content: parsed.content,
          subject: parsed.subject
        }, base);
        const e = res.entry;
        return {
          mode: 'tool',
          tool: 'knowledge-created',
          title: '已记入知识点',
          summary: `已把「${e.title}」存入知识点${e.category ? `，归类到「${e.category}」` : ''}。${res.updatedExisting ? '同名条目已更新为最新表述。' : ''}`,
          entry: e,
          score: 0
        };
      }
      return null;
    }

    // ——— 记待办 ———
    const addVerb = /(记一下|记下|帮我记|帮忙记|提醒我|加个待办|添加待办|新建待办|建个待办|记个待办|记一个待办)/.test(s);
    const todoContext = /(交|截止|ddl|作业|报告|论文|实验|考试|开会|班会|复习|背|提交|完成|提醒|打卡|报名|办理|领取)/i.test(s);
    if (addVerb && todoContext) {
      const parsed = parseTodoText(q, base, rec.courses);
      if (!parsed.dueAt) {
        return {
          mode: 'tool',
          tool: 'todo-need-time',
          title: '还差一个截止时间',
          summary: `好的，要记「${parsed.title}」。你想什么时候提醒你？`,
          todoDraft: { title: parsed.title, course: parsed.course },
          score: 0
        };
      }
      const todo = this.addTodo(key, demo, {
        title: parsed.title,
        dueAt: parsed.dueAt,
        course: parsed.course,
        priority: /(重要|急|尽快|马上)/.test(s) ? 'high' : 'normal'
      }, base);
      return {
        mode: 'tool',
        tool: 'todo-created',
        title: '已加入待办',
        summary: `已记下：「${todo.title}」，截止 ${todo.dueLabel}${todo.course ? `（${todo.course}）` : ''}。到点会在这里提醒你。`,
        todo,
        score: 0
      };
    }

    // ——— 今日 / 明日安排 ———
    if (/(今天|今日|明天|明日).*(安排|计划|上什么课|有什么课|要做什么|要干什么|课多吗)|今日安排|整理(?:一下)?(?:今天|今日)的安排/.test(s)) {
      const target = /明天|明日/.test(s) ? addDays(base, 1) : base;
      const day = this.dayView(key, demo, target, base);
      const parts = [];
      if (day.courses.length) {
        const first = day.courses[0];
        parts.push(`${day.weekdayName}有 ${day.courses.length} 节课，第一节 ${first.time.split('-')[0]} 在${first.location || '教室'} 上《${first.title}》`);
      } else {
        parts.push(`${day.weekdayName}没有课`);
      }
      const todayTodos = day.todos.filter((t) => !t.done);
      if (todayTodos.length) {
        parts.push(`另有 ${todayTodos.length} 项待办到期${todayTodos.some((t) => t.overdue) ? '（含逾期）' : ''}`);
      } else {
        parts.push('也没有到期的待办');
      }
      if (day.inTerm) parts.push(`当前是第 ${day.week} 周`);
      return {
        mode: 'tool',
        tool: 'today',
        title: `${/明天|明日/.test(s) ? '明天' : '今天'}的安排`,
        summary: `${day.shortDate} ${day.weekdayName}：${parts.join('；')}。`,
        day,
        score: 0
      };
    }

    // ——— 考试安排 ———
    if (/(考试|考场|座位).*(安排|时间|地点|什么时候|哪天|几号|在哪)|最近.*考试|期末.*考试/.test(s) &&
      !/(违纪|作弊|处理|规定|办法|补考|重修)/.test(s)) {
      const list = this.listExams(key, demo, base);
      if (!list.upcoming.length) {
        return {
          mode: 'tool',
          tool: 'exams',
          title: '考试安排',
          summary: '目前没有登记将要到来的考试。可以在「功能大厅 → 考试」里添加考试时间、地点和座位。',
          exams: list,
          score: 0
        };
      }
      const next = list.next;
      return {
        mode: 'tool',
        tool: 'exams',
        title: '考试安排',
        summary: `最近一场考试是 ${next.dateLabel} ${next.timeLabel} 的《${next.course}》，还有 ${next.daysLeft} 天，地点${next.location || '待定'}${next.seat ? `（座位 ${next.seat}）` : ''}。`,
        exams: list,
        score: 0
      };
    }

    // ——— 成绩 / GPA ———
    if (/(我的)?(成绩|绩点|GPA|gpa|均分)|考了多少|绩点多少|学分.*(多少|够)/.test(s) &&
      !/(录入|换算|计算方式|规定|办法)/.test(s)) {
      const g = this.grades(key, demo, base, '');
      const sum = g.summary;
      if (!sum.count) {
        return {
          mode: 'tool',
          tool: 'grades',
          title: '成绩概览',
          summary: '还没有录入成绩。可以在「功能大厅 → 成绩」里手动录入，录入后会自动计算加权 GPA 和均分。',
          grades: g,
          score: 0
        };
      }
      return {
        mode: 'tool',
        tool: 'grades',
        title: '成绩概览',
        summary: `当前共 ${sum.count} 门课、${sum.credits} 学分，加权 GPA ${sum.gpa}（满分 4.0），加权均分 ${sum.avgScore}，及格率 ${sum.passRate}%。`,
        grades: g,
        score: 0
      };
    }

    // ——— 课表查询 ———
    if (/(课表|课程安排|有哪些课|有什么课|上什么课|几节课|在哪上课|上课地点|教室在哪|什么时候上课|哪几门课|周[一二三四五六日天].*(课|上课))/.test(s) && !/(校园活动|活动)/.test(s)) {
      const cur = this._weekNo(rec, base);
      let week = cur.week || 1;
      let explicit = false;
      if (/下周|下星期|下个星期/.test(s)) { week = (cur.week || 1) + 1; explicit = true; }
      else if (/这周|本周|这个星期|这星期/.test(s)) { week = cur.week || 1; explicit = true; }
      else {
        const wm = /第([0-9一二三四五六七八九十]{1,3})周/.exec(s);
        if (wm) { week = toNumber(wm[1]); explicit = true; }
      }
      const dm = /(?:周|星期|礼拜)([一二三四五六日天])/.exec(s);
      const dayFilter = dm ? weekdayFromCn(dm[1]) : null;
      const view = this.week(key, demo, week, base);
      let days = view.days;
      if (dayFilter) days = days.filter((d) => d.weekday === dayFilter);
      const count = days.reduce((n, d) => n + d.courses.length, 0);
      const scope = `${dayFilter ? WEEKDAYS[dayFilter] : `第 ${view.week} 周`}`;
      let summary;
      if (count) {
        const first = days.find((d) => d.courses.length);
        const firstCourse = first ? first.courses[0] : null;
        summary = `${scope}共有 ${count} 节课${firstCourse ? `，第一节是${first.name} ${firstCourse.time} 的《${firstCourse.title}》` : ''}。`;
      } else {
        summary = `${scope}没有排课${view.afterTerm ? '（已超出本学期教学周）' : ''}，可以好好休息或安排自习。`;
      }
      return {
        mode: 'tool',
        tool: 'schedule',
        title: explicit || dayFilter ? '课表查询结果' : '本周课表',
        summary,
        week: view.week,
        weekLabel: `第 ${view.week} 周`,
        termName: view.termName,
        days,
        count,
        score: 0
      };
    }

    // ——— 待办查询 ———
    if (/(有哪些待办|待办(?:列表|有哪些|清单)|有什么待办|还有什么没做|什么时候交|什么时候截止|截止日期|截止时间|要交什么|ddl)/i.test(s)) {
      const list = this.listTodos(key, demo, base, 'open');
      const allOpen = list.groups.reduce((acc, g) => acc.concat(g.items), []);
      if (!allOpen.length) {
        return {
          mode: 'tool',
          tool: 'todos',
          title: '待办清单',
          summary: '目前没有未完成的待办。可以直接说「记一下，周五下午三点前交实验报告」，我就帮你记。',
          list,
          score: 0
        };
      }
      const first = allOpen[0];
      const overdue = allOpen.filter((t) => t.overdue).length;
      return {
        mode: 'tool',
        tool: 'todos',
        title: '待办清单',
        summary: `你有 ${allOpen.length} 项未完成待办${overdue ? `（${overdue} 项已逾期）` : ''}，最近的一项是「${first.title}」，截止 ${first.dueLabel}。`,
        list,
        score: 0
      };
    }

    // ——— 知识点查询 / 复习 ———
    if (/(知识点|笔记|我记过|复习)/.test(s)) {
      const reviewMode = /(复习|自测|回顾)/.test(s);
      let kw = s
        .replace(/(?:帮我|请|麻烦)?\s*(?:复习|回顾|自测)(?:一下|下)?/g, ' ')
        .replace(/(?:我|你)?(?:记过|记了|有|存了|保存了|记的)?(?:哪些|什么|多少)?(?:知识点|笔记|知识)/g, ' ')
        .replace(/[?？。，,、；;:：]/g, ' ')
        .replace(/(?:关于|有关|相关|一下|看看|查查|查找|搜索)/g, ' ')
        .trim();
      if (kw.length < 2) kw = '';
      const list = this.listKnowledge(key, demo, base, { q: kw, dueOnly: reviewMode && !kw, limit: 8 });
      if (!list.entries.length) {
        return {
          mode: 'tool',
          tool: 'knowledge',
          title: reviewMode ? '今日复习' : '知识点',
          summary: kw ? `没有找到与「${kw}」相关的知识点。` : '知识点库还是空的，可以说「记个知识点：TCP 三次握手是……，归到计算机网络」。',
          entries: [],
          query: kw,
          review: reviewMode,
          score: 0
        };
      }
      const summary = reviewMode
        ? `有 ${list.due} 个知识点到了复习时间${kw ? `（与「${kw}」相关 ${list.entries.length} 条）` : ''}，按「先回想、再翻看」的顺序过一遍。`
        : `找到 ${list.entries.length} 条知识点${kw ? `（关键词「${kw}」）` : ''}。`;
      return {
        mode: 'tool',
        tool: 'knowledge',
        title: reviewMode ? '今日复习' : '知识点',
        summary,
        entries: list.entries,
        query: kw,
        review: reviewMode,
        score: 0
      };
    }

    return null;
  }
}

/* 日期展示：今天/明天/后天 + 时间，或 12月5日（周六）15:00 */
function dueLabel(due, now) {
  const base = now || new Date();
  const today = startOfDay(base);
  const day = startOfDay(due);
  const diff = Math.round((day - today) / 86400000);
  const time = `${pad2(due.getHours())}:${pad2(due.getMinutes())}`;
  let prefix;
  if (diff === 0) prefix = '今天';
  else if (diff === 1) prefix = '明天';
  else if (diff === 2) prefix = '后天';
  else if (diff === -1) prefix = '昨天';
  else prefix = `${due.getMonth() + 1}月${due.getDate()}日（${WEEKDAYS[weekdayOf(due)]}）`;
  return `${prefix} ${time}`;
}

module.exports = {
  Workbench,
  WEEKDAYS,
  DEFAULT_PERIODS,
  expandWeeks,
  parseScheduleText,
  parseTodoText,
  parseKnowledgeText,
  matchCategory,
  defaultTerm,
  weekOfDate,
  periodRange,
  dueLabel
};