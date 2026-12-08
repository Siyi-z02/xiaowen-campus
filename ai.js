'use strict';
/* ============================================================================
 *  晓问校园 · AI 模型接入
 *  ---------------------------------------------------------------------------
 *  · 配置保存在 data/ai-config.json，按用户隔离
 *  · API Key 用本机用户名 + 主机名派生的密钥做 AES-256-GCM 加密，不落明文
 *  · 只支持 OpenAI 兼容的 /chat/completions 接口（DeepSeek / 通义 / 智谱 / Kimi
 *    以及自定义兼容端点都可以）
 * ==========================================================================*/

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const PROVIDERS = {
  deepseek: { label: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
  qwen: { label: '通义千问（DashScope）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  zhipu: { label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  moonshot: { label: 'Kimi（Moonshot）', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  custom: { label: '自定义（OpenAI 兼容）', baseUrl: '', model: '' }
};

const TIMEOUT_MS = 60000;

/* —— 本机密钥派生 / 加解密 —— */

function deriveKey(salt) {
  const identity = `${os.userInfo().username || 'user'}@${os.hostname() || 'host'}`;
  return crypto.scryptSync(identity, salt, 32);
}

function encrypt(plain) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(salt), iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([salt, iv, tag, body]).toString('base64');
}

function decrypt(payload) {
  try {
    const buf = Buffer.from(String(payload || ''), 'base64');
    if (buf.length < 45) return '';
    const salt = buf.subarray(0, 16);
    const iv = buf.subarray(16, 28);
    const tag = buf.subarray(28, 44);
    const body = buf.subarray(44);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(salt), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch (_) {
    return '';
  }
}

function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

function cleanUrl(value) {
  const s = String(value || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) throw new Error('服务地址必须以 http:// 或 https:// 开头');
  return s;
}

function cleanModel(value) {
  return String(value || '').trim().slice(0, 100);
}

/* —— 配置存储 —— */

class AIConfigStore {
  constructor(root) {
    this.file = path.join(root, 'data', 'ai-config.json');
    this.state = this._load();
  }

  _load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return parsed && typeof parsed === 'object' && parsed.users ? parsed : { version: 1, users: {} };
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

  _rec(key) {
    const k = String(key || 'guest');
    return { key: k, rec: this.state.users[k] || null };
  }

  /** 返回给前端的配置：永远不含明文 Key */
  get(key) {
    const rec = this.state.users[String(key || 'guest')] || null;
    if (!rec) {
      return {
        provider: 'custom', baseUrl: '', model: '', enabled: false,
        hasKey: false, keyHint: '', configured: false,
        providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, baseUrl: p.baseUrl, model: p.model }))
      };
    }
    return {
      provider: rec.provider || 'custom',
      baseUrl: rec.baseUrl || '',
      model: rec.model || '',
      enabled: Boolean(rec.enabled),
      hasKey: Boolean(rec.apiKeyEnc),
      keyHint: rec.keyHint || '',
      configured: Boolean(rec.apiKeyEnc && rec.model && rec.baseUrl),
      updatedAt: rec.updatedAt || 0,
      providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, baseUrl: p.baseUrl, model: p.model }))
    };
  }

  /** 内部使用：包含解密后的 Key */
  raw(key) {
    const rec = this.state.users[String(key || 'guest')] || null;
    if (!rec) return null;
    return {
      provider: rec.provider || 'custom',
      baseUrl: rec.baseUrl || '',
      model: rec.model || '',
      enabled: Boolean(rec.enabled),
      apiKey: rec.apiKeyEnc ? decrypt(rec.apiKeyEnc) : ''
    };
  }

  save(key, patch) {
    const k = String(key || 'guest');
    const provider = patch && PROVIDERS[patch.provider] ? patch.provider : 'custom';
    const preset = PROVIDERS[provider];
    const baseUrl = cleanUrl(patch && patch.baseUrl != null ? patch.baseUrl : preset.baseUrl);
    const model = cleanModel(patch && patch.model != null ? patch.model : preset.model);
    if (!baseUrl) throw new Error('请填写服务地址，例如 https://api.deepseek.com');
    if (!model) throw new Error('请填写模型名称，例如 deepseek-chat');
    const enabled = Boolean(patch && patch.enabled);

    const prev = this.state.users[k] || {};
    let apiKeyEnc = prev.apiKeyEnc || '';
    let keyHint = prev.keyHint || '';
    const newKey = String((patch && patch.apiKey) || '').trim();
    if (patch && patch.clearKey) {
      apiKeyEnc = '';
      keyHint = '';
    } else if (newKey) {
      apiKeyEnc = encrypt(newKey);
      keyHint = maskKey(newKey);
    }
    if (enabled && !apiKeyEnc) throw new Error('启用 AI 回答前请先填写 API Key');

    this.state.users[k] = {
      provider,
      baseUrl,
      model,
      enabled,
      apiKeyEnc,
      keyHint,
      updatedAt: Date.now()
    };
    this._save();
    return this.get(k);
  }

  clear(key) {
    const k = String(key || 'guest');
    delete this.state.users[k];
    this._save();
    return this.get(k);
  }
}

/* —— 模型调用 —— */

function chatUrl(baseUrl) {
  const base = cleanUrl(baseUrl);
  if (!base) throw new Error('模型服务地址为空');
  if (/\/chat\/completions$/i.test(base)) return base;
  return `${base}/chat/completions`;
}

async function callChat(config, messages, opts = {}) {
  const baseUrl = config && config.baseUrl;
  const apiKey = config && config.apiKey;
  const model = cleanModel(config && config.model);
  if (!baseUrl) throw new Error('未配置模型服务地址');
  if (!apiKey) throw new Error('未配置 API Key');
  if (!model) throw new Error('未配置模型名称');

  const body = {
    model,
    messages,
    temperature: Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0.3,
    max_tokens: Number(opts.maxTokens) > 0 ? Number(opts.maxTokens) : 1200,
    stream: false
  };

  let res;
  try {
    res = await fetch(chatUrl(baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : TIMEOUT_MS)
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw new Error('模型请求超时，请检查网络或服务地址');
    }
    throw new Error(`无法连接模型服务：${e.message}`);
  }

  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  if (!res.ok) {
    const detail = data && data.error
      ? (typeof data.error === 'string' ? data.error : data.error.message || JSON.stringify(data.error))
      : text.slice(0, 300);
    throw new Error(`模型接口返回 ${res.status}：${detail || '未知错误'}`);
  }
  if (!data) throw new Error('模型返回的内容不是合法 JSON');
  const choice = data.choices && data.choices[0];
  let content = choice && choice.message ? choice.message.content : '';
  if (Array.isArray(content)) {
    content = content.map((x) => (typeof x === 'string' ? x : x && x.text ? x.text : '')).join('');
  }
  content = String(content || '').trim();
  if (!content) {
    const reason = choice && choice.finish_reason ? `（finish_reason: ${choice.finish_reason}）` : '';
    throw new Error(`模型返回了空内容${reason}`);
  }
  return {
    content,
    model: data.model || model,
    usage: data.usage || null
  };
}

async function testConnection(config, opts = {}) {
  const started = Date.now();
  try {
    const result = await callChat(config, [
      { role: 'system', content: '你是连接测试助手，只回复“OK”。' },
      { role: 'user', content: '请回复 OK' }
    ], { temperature: 0, maxTokens: 16, timeoutMs: opts.timeoutMs || 30000 });
    return {
      ok: true,
      latency: Date.now() - started,
      model: result.model,
      reply: String(result.content).slice(0, 80)
    };
  } catch (e) {
    return { ok: false, latency: Date.now() - started, error: e.message };
  }
}

module.exports = { AIConfigStore, PROVIDERS, callChat, testConnection, maskKey };