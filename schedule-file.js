'use strict';
/* ============================================================================
 *  课表文件解析（零依赖）
 *  ---------------------------------------------------------------------------
 *  · .xlsx：内置一个精简的 ZIP + XML 读取器，只取第一个/最像课表的工作表
 *  · .csv / .txt：支持 UTF-8 / GBK，识别逗号、制表符、分号分隔
 *  · 表格 → 课程：既支持「一行一门课」的清单表，也支持「行=节次、列=星期」的网格课表
 * ==========================================================================*/

const zlib = require('node:zlib');

/* ========================================================================== *
 *  1. ZIP（xlsx 是 zip 包）
 * ========================================================================== */

function readZip(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 xlsx 文件（缺少 ZIP 目录）');

  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const files = new Map();

  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.slice(offset + 46, offset + 46 + nameLen).toString('utf8');

    if (localOffset + 30 <= buf.length && buf.readUInt32LE(localOffset) === 0x04034b50) {
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = buf.slice(dataStart, dataStart + compressedSize);
      try {
        let data;
        if (method === 0) data = compressed;
        else if (method === 8) data = zlib.inflateRawSync(compressed);
        if (data) files.set(name, data);
      } catch (_) { /* 跳过无法解压的条目 */ }
    }
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

/* ========================================================================== *
 *  2. XML / 工作表
 * ========================================================================== */

function decodeXml(value) {
  return String(value == null ? '' : value)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function columnIndex(ref) {
  const m = /^([A-Z]+)/i.exec(String(ref || ''));
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function parseSharedStrings(xml) {
  const out = [];
  if (!xml) return out;
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const text = [...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
      .map((m) => decodeXml(m[1])).join('');
    out.push(text);
  }
  return out;
}

function cellValue(attrs, inner, shared) {
  const typeM = /\bt="([^"]+)"/.exec(attrs);
  const type = typeM ? typeM[1] : '';
  if (type === 'inlineStr') {
    return [...String(inner || '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)]
      .map((m) => decodeXml(m[1])).join('');
  }
  const vM = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(String(inner || ''));
  const raw = vM ? decodeXml(vM[1]) : '';
  if (type === 's') return shared[Number(raw)] != null ? shared[Number(raw)] : '';
  if (type === 'b') return raw === '1' ? 'TRUE' : 'FALSE';
  return raw;
}

function parseSheetXml(xml, shared) {
  const rows = [];
  for (const rowM of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rowAttr = rowM[1];
    const rowNumM = /\br="(\d+)"/.exec(rowAttr);
    const rowNum = rowNumM ? Number(rowNumM[1]) : rows.length + 1;
    const cells = [];
    for (const cellM of rowM[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellM[1];
      const refM = /\br="([A-Z]+\d+)"/i.exec(attrs);
      if (!refM) continue;
      const col = columnIndex(refM[1]);
      if (col < 0 || col > 200) continue;
      cells[col] = cellValue(attrs, cellM[2] || '', shared);
    }
    const width = Math.max(cells.length, 1);
    const normalized = [];
    for (let i = 0; i < width; i++) normalized.push(cells[i] == null ? '' : String(cells[i]));
    rows[rowNum - 1] = normalized;
  }
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];

  const merges = [];
  for (const m of xml.matchAll(/<mergeCell\b[^>]*ref="([^"]+)"/g)) {
    const [a, b] = m[1].split(':');
    const m1 = /^([A-Z]+)(\d+)$/i.exec(a || '');
    const m2 = /^([A-Z]+)(\d+)$/i.exec(b || '');
    if (m1 && m2) {
      merges.push({
        r1: Number(m1[2]) - 1, c1: columnIndex(m1[1]),
        r2: Number(m2[2]) - 1, c2: columnIndex(m2[1])
      });
    }
  }
  return { rows, merges };
}

function expandMerges(rows, merges) {
  for (const m of merges) {
    const value = (rows[m.r1] && rows[m.r1][m.c1]) || '';
    if (!value) continue;
    for (let r = m.r1; r <= m.r2; r++) {
      if (!rows[r]) rows[r] = [];
      for (let c = m.c1; c <= m.c2; c++) rows[r][c] = value;
    }
  }
}

function weekdayScore(rows) {
  const text = rows.slice(0, 12).flat().join(' ');
  return (text.match(/(?:周|星期|礼拜)\s*[一二三四五六日天]/g) || []).length;
}

/** 读取 xlsx，返回最像课表的一个工作表 { name, rows } */
function parseXlsx(buffer) {
  const files = readZip(buffer);
  const sharedXml = files.get('xl/sharedStrings.xml');
  const shared = sharedXml ? parseSharedStrings(sharedXml.toString('utf8')) : [];

  const sheetFiles = [...files.keys()]
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!sheetFiles.length) throw new Error('xlsx 里没有找到工作表');

  let best = null;
  let bestScore = -1;
  sheetFiles.slice(0, 8).forEach((name, index) => {
    try {
      const xml = files.get(name).toString('utf8');
      const { rows, merges } = parseSheetXml(xml, shared);
      expandMerges(rows, merges);
      const score = weekdayScore(rows);
      if (score > bestScore) {
        bestScore = score;
        best = { name: name.replace(/^.*\//, '').replace(/\.xml$/i, ` (第 ${index + 1} 个表)`), rows };
      }
    } catch (_) {}
  });
  if (!best) throw new Error('没能读取 xlsx 的工作表');

  // 去掉末尾整行为空的行/列
  const rows = best.rows.filter((r) => r.some((c) => String(c || '').trim()));
  const maxCols = rows.reduce((n, r) => Math.max(n, r.length), 0);
  for (const r of rows) while (r.length < maxCols) r.push('');
  return { name: best.name, rows };
}

/* ========================================================================== *
 *  3. CSV / 文本
 * ========================================================================== */

function decodeText(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  let text = buf.toString('utf8');
  if (text.includes('\uFFFD')) {
    try { text = new TextDecoder('gbk').decode(buf); } catch (_) {}
  }
  return text.replace(/^\uFEFF/, '');
}

function parseCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const firstLine = src.split(/\r?\n/)[0] || '';
  const counts = {
    ',': (firstLine.match(/,/g) || []).length,
    '\t': (firstLine.match(/\t/g) || []).length,
    ';': (firstLine.match(/;/g) || []).length
  };
  const delimiter = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === delimiter) { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    if (ch === '\r') continue;
    cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows.map((r) => r.map((c) => String(c || '').trim()));
}

/* ========================================================================== *
 *  4. 表格 → 课程
 * ========================================================================== */

const WEEKDAY = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 };
const DEFAULT_WEEKS = '1-18';

function weekdayOfCell(value) {
  const s = String(value || '');
  const m = /(?:周|星期|礼拜)\s*([一二三四五六日天1-7])/.exec(s);
  if (m) {
    if (/[1-7]/.test(m[1])) return Number(m[1]);
    return WEEKDAY[m[1]] || 0;
  }
  const n = /^\s*([1-7])\s*$/.exec(s);
  return n ? Number(n[1]) : 0;
}

function periodsOfCell(value) {
  const s = String(value || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 65248));
  if (!/\d/.test(s)) return [];
  const out = new Set();
  for (const part of s.split(/[,，、;；]/)) {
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

const WEEKS_RE = /([0-9][0-9,，、\-~—–至到\s]*?)\s*(?:[（(［\[]\s*)?(单|双)?\s*周\s*[）)］\]]?/;

function weeksOfCell(value) {
  const m = WEEKS_RE.exec(String(value || ''));
  if (!m) return '';
  let spec = m[1]
    .replace(/[，、]/g, ',')
    .replace(/[~—–至到]/g, '-')
    .replace(/\s+/g, '')
    .replace(/^,+|,+$/g, '');
  if (!/\d/.test(spec)) return '';
  return spec + (m[2] ? `(${m[2]})` : '');
}

function isDateLike(value) {
  return /^\d{1,2}\s*[-/.]\s*\d{1,2}$/.test(String(value || '').trim());
}

function headerMap(cells) {
  const map = {};
  const find = (re) => cells.findIndex((c) => re.test(String(c || '')));
  map.title = find(/课程|科目|教学班/);
  map.weekday = find(/星期|周几|礼拜|上课日/);
  map.periods = find(/节次|节|时间|学时/);
  map.weeks = find(/周次|起止周|上课周/);
  map.location = find(/地点|教室|场地|上课地/);
  map.teacher = find(/教师|老师|任课/);
  return map;
}

function looksLikeHeaderRow(cells) {
  const joined = cells.join(' ');
  return /课程|科目|教学班/.test(joined) && /(星期|周几|礼拜|节次)/.test(joined);
}

function rowOrientedCourses(rows) {
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const cells = rows[i];
    if (!looksLikeHeaderRow(cells)) continue;
    const map = headerMap(cells);
    const out = [];
    for (let r = i + 1; r < rows.length; r++) {
      const row = rows[r];
      const title = String(row[map.title >= 0 ? map.title : 0] || '').trim();
      if (!title || looksLikeHeaderRow(row)) continue;
      const weekday = weekdayOfCell(row[map.weekday >= 0 ? map.weekday : -1]);
      const periods = periodsOfCell(row[map.periods >= 0 ? map.periods : -1]);
      if (!weekday || !periods.length) continue;
      const weeks = weeksOfCell(row[map.weeks >= 0 ? map.weeks : -1]) || DEFAULT_WEEKS;
      const location = String(row[map.location >= 0 ? map.location : -1] || '').trim();
      const teacher = String(row[map.teacher >= 0 ? map.teacher : -1] || '').trim();
      out.push({ title, weekday, periods, weeks, location, teacher });
    }
    if (out.length) return out;
  }
  return [];
}

/* 常见姓氏：用于把「课程名+教师」粘在一行时拆开，例如「计算机动画制作钟斌」 */
const SURNAMES = '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯管卢莫经房裘缪干解应宗丁宣邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘斜厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公';

function isSurnameChar(ch) {
  return Boolean(ch) && SURNAMES.includes(ch);
}

/** 「课程名+教师」粘在一起时尝试拆出末尾 2–3 字教师 */
function splitTrailingTeacher(title) {
  const s = String(title || '').trim();
  if (s.length < 5) return null;
  if (/[）)0-9A-Za-z]$/.test(s)) return null;
  for (const n of [3, 2]) {
    if (s.length - n < 2) continue;
    const tail = s.slice(-n);
    if (!/^[\u4e00-\u9fa5]+$/.test(tail)) continue;
    if (isSurnameChar(tail[0])) {
      return { title: s.slice(0, -n).trim(), teacher: tail };
    }
  }
  return null;
}

const PERIOD_RE = /[\[［(（]?\s*(?:第\s*)?(\d{1,2})(?:\s*[-~—–至到]\s*(\d{1,2}))?\s*节\s*[\]］)）]?/g;

function stripCourseMeta(text) {
  let out = String(text || '');
  // 周次
  const wm = WEEKS_RE.exec(out);
  if (wm) out = out.replace(wm[0], ' ');
  // 节次（[01-02节］、第1-2节、第3节）
  const periods = new Set();
  out = out.replace(PERIOD_RE, (full, a, b) => {
    if (b) {
      const start = Number(a);
      const end = Number(b);
      for (let p = Math.min(start, end); p <= Math.max(start, end); p++) periods.add(p);
    } else {
      periods.add(Number(a));
    }
    return ' ';
  });
  // 残留的「（周）」
  out = out.replace(/[（(]\s*周\s*[)）]/g, ' ').replace(/\s+$/, '');
  return { text: out, weeks: wm ? weeksOfCell(wm[0]) : '', periods: [...periods] };
}

const LOCATION_RE = /@|楼|室|馆|场|厅|中心|机房|校区|^教[一二三四五六七八九十\d]/;

function parseCellText(raw) {
  let text = String(raw || '').replace(/\r/g, '').trim();
  if (!text || isDateLike(text)) return null;

  const meta = stripCourseMeta(text);
  text = meta.text;

  let lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return null;

  let forcedLocIndex = -1;
  // 单行单元格里可能出现「课程名@教室」：拆成两行，方便分别提取标题与地点
  if (lines.length === 1 && lines[0].includes('@')) {
    const idx = lines[0].indexOf('@');
    const before = lines[0].slice(0, idx).trim();
    const after = lines[0].slice(idx + 1).trim();
    lines = [before, after].filter(Boolean);
    forcedLocIndex = 1;
  }

  let location = '';
  let teacher = '';
  const locLineIndex = forcedLocIndex >= 0
    ? forcedLocIndex
    : lines.findIndex((l) => LOCATION_RE.test(l));
  if (locLineIndex >= 0) {
    let loc = lines[locLineIndex].replace(/^@\s*/, '').trim();
    const tm = /[（(]\s*([\u4e00-\u9fa5]{2,3}|[A-Za-z][A-Za-z .]{1,20})\s*[)）]\s*$/.exec(loc);
    if (tm) {
      teacher = tm[1].trim();
      loc = loc.slice(0, tm.index).trim();
    }
    location = loc.replace(/^@\s*/, '').trim();
    lines.splice(locLineIndex, 1);
  }

  // 教师常单独占一行（2–4 个汉字）
  if (lines.length >= 2) {
    const last = lines[lines.length - 1].trim();
    if (/^[\u4e00-\u9fa5]{2,4}$/.test(last) && !/^[（(]/.test(last)) {
      teacher = last;
      lines.pop();
    }
  }

  let title = lines.join('').replace(/\s+/g, ' ').trim();
  if (!teacher) {
    const split = splitTrailingTeacher(title);
    if (split) {
      title = split.title;
      teacher = split.teacher;
    }
  }

  title = title
    .replace(/^@\s*/, '')
    .replace(/^[\d.\s、-]+/, '')
    .replace(/([\u4e00-\u9fa5])\s*P\s*$/, '$1')
    .replace(/[（(]\s*[)）]$/, '')
    .trim();

  if (!title || isDateLike(title)) return null;

  return {
    title,
    weeks: meta.weeks || DEFAULT_WEEKS,
    periods: meta.periods,
    location,
    teacher
  };
}

function gridCourses(rows) {
  let headerRow = -1;
  let dayCols = [];
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const cols = [];
    rows[r].forEach((cell, c) => {
      const wd = weekdayOfCell(cell);
      if (wd) cols.push({ c, wd });
    });
    if (cols.length >= 2) { headerRow = r; dayCols = cols; break; }
  }
  if (headerRow < 0) return [];

  const cols = dayCols.slice().sort((a, b) => a.c - b.c);
  let lastPeriod = 0;
  const out = [];

  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    const values = cols.map((x) => String(row[x.c] || '').trim());
    if (!values.some(Boolean)) continue;
    if (values.every((v) => !v || isDateLike(v))) continue;

    const label = String(row[0] || '').trim();
    let rowPeriods = periodsOfCell(label);
    if (!rowPeriods.length) {
      rowPeriods = [lastPeriod + 1];
    }
    lastPeriod = Math.max(lastPeriod, rowPeriods[rowPeriods.length - 1]);
    if (!rowPeriods.length || rowPeriods[0] < 1 || rowPeriods[0] > 20) continue;

    cols.forEach((x, i) => {
      const raw = values[i];
      if (!raw || isDateLike(raw)) return;
      // 一个单元格里可能用 ---- 分隔多门课
      const chunks = raw.split(/\n\s*-{2,}\s*\n|\s*-{3,}\s*/).map((s) => s.trim()).filter(Boolean);
      chunks.forEach((chunk) => {
        const parsed = parseCellText(chunk);
        if (!parsed) return;
        out.push({
          title: parsed.title,
          weekday: x.wd,
          periods: parsed.periods && parsed.periods.length ? parsed.periods.slice() : rowPeriods.slice(),
          weeks: parsed.weeks,
          location: parsed.location,
          teacher: parsed.teacher
        });
      });
    });
  }

  // 合并连续节次的同一门课（合并单元格展开 / 一节行对应多节）
  const grouped = [];
  for (const course of out) {
    const key = `${course.title}|${course.weekday}|${course.weeks}|${course.location}|${course.teacher}`;
    const target = grouped.find((g) => {
      if (g._key !== key) return false;
      const last = g.periods[g.periods.length - 1];
      return last === course.periods[0] - 1;
    });
    if (target) {
      target.periods = [...new Set([...target.periods, ...course.periods])].sort((a, b) => a - b);
    } else {
      grouped.push({ ...course, periods: course.periods.slice(), _key: key });
    }
  }
  return grouped.map(({ _key, ...c }) => c);
}

/** 通用表格 → 课程 */
function gridToCourses(rows) {
  const list = rowOrientedCourses(rows);
  if (list.length) return { courses: list, mode: 'table' };
  const grid = gridCourses(rows);
  return { courses: grid, mode: 'grid' };
}

/** 表格转成文本，供 AI 兜底解析 */
function rowsToText(rows) {
  return rows.slice(0, 120).map((row) =>
    row.map((c) => String(c || '').replace(/\s+/g, ' ').trim()).join(' | ')
  ).join('\n').slice(0, 12000);
}

module.exports = {
  parseXlsx,
  parseCsv,
  decodeText,
  gridToCourses,
  rowsToText,
  weekdayScore
};