'use strict';
/* ============================================================================
 *  晓问校园 · 桌面版主进程（Electron）
 *  ---------------------------------------------------------------------------
 *  职责：
 *    1. 启动本地服务（优先用 Electron 自带 Node，失败则退回系统 node）
 *    2. 等服务就绪后打开应用窗口（无地址栏、无菜单）
 *    3. 关闭窗口时结束子进程
 * ==========================================================================*/

const { app, BrowserWindow, shell, dialog } = require('electron');
const { spawn, exec } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const ROOT = __dirname;
const PORT = 3000;
const APP_URL = `http://127.0.0.1:${PORT}/?desktop=1`;
/* 服务版本：健康检查不一致时说明是旧进程，需要结束后重启，避免复用旧接口 */
const SERVER_BUILD = '2026-12-04-ai-3';

let serverProc = null;
let win = null;

/* ---------- 健康检查 ---------- */
function health() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/api/health`, (res) => {
      let body = '';
      res.on('data', (c) => {
        body += c;
        if (body.length > 4096) req.destroy();
      });
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve('down'); return; }
        try {
          const data = JSON.parse(body);
          if (!data || data.ok !== true || !('kb' in data)) { resolve('foreign'); return; }
          resolve(data.build === SERVER_BUILD ? 'current' : 'stale');
        } catch (_) {
          resolve('foreign');
        }
      });
    });
    req.on('error', () => resolve('down'));
    req.setTimeout(900, () => { req.destroy(); resolve('down'); });
  });
}

async function waitHealthy(timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await health() === 'current') return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/* ---------- 结束占用端口的旧版服务（只处理本应用旧进程） ---------- */
function stopStaleServer() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') { resolve(false); return; }
    exec('netstat -ano -p tcp', { windowsHide: true }, (err, stdout) => {
      if (err) { resolve(false); return; }
      const line = String(stdout).split(/\r?\n/).find((l) =>
        new RegExp(`:${PORT}\\s+.*LISTENING\\s+\\d+`).test(l));
      if (!line) { resolve(false); return; }
      const m = /LISTENING\s+(\d+)/.exec(line);
      if (!m) { resolve(false); return; }
      exec(`taskkill /F /PID ${m[1]}`, { windowsHide: true }, () => {
        setTimeout(() => resolve(true), 600);
      });
    });
  });
}

/* ---------- 启动本地服务 ---------- */
function spawnServer(useElectronNode) {
  const env = { ...process.env };
  let bin;

  if (useElectronNode) {
    bin = process.execPath;
    env.ELECTRON_RUN_AS_NODE = '1';   // 让 Electron 以纯 Node 模式运行
  } else {
    bin = process.platform === 'win32' ? 'node.exe' : 'node';
  }

  const proc = spawn(bin, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
    windowsHide: true
  });

  proc.on('error', (e) => console.error('[server] spawn error:', e.message));
  proc.on('exit', () => { if (serverProc === proc) serverProc = null; });
  serverProc = proc;
}

function killServer() {
  if (!serverProc) return;
  try { serverProc.kill(); } catch (_) {}
  serverProc = null;
}

async function ensureServer() {
  const state = await health();
  if (state === 'current') return true;     // 已有新版实例在跑，直接复用
  if (state === 'stale') {
    // 旧版服务还占着端口：先结束它，否则新服务起不来
    await stopStaleServer();
  }

  spawnServer(true);                        // 先试 Electron 自带 Node
  if (await waitHealthy(6000)) return true;
  killServer();

  spawnServer(false);                       // 再试系统 node
  return await waitHealthy(12000);
}

/* ---------- 窗口 ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 1080,
    minHeight: 680,
    title: '晓问校园 · AI 校园智能问答助手',
    icon: path.join(ROOT, 'assets', 'app.ico'),
    backgroundColor: '#F1F3F9',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => win.show());
  win.loadURL(APP_URL);

  // 弹窗里的「在浏览器中打开」交给系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => { win = null; });
}

/* ---------- 生命周期 ---------- */
app.whenReady().then(async () => {
  const ok = await ensureServer();
  if (!ok) {
    dialog.showErrorBox(
      '服务启动失败',
      '本地服务未能启动。\n\n请确认目录完整（server.js、data、db），或先双击 stop.bat 释放端口 3000。'
    );
  }
  createWindow();
});

app.on('window-all-closed', () => {
  killServer();
  app.quit();
});

app.on('before-quit', killServer);
process.on('exit', killServer);

