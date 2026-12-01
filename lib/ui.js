'use strict';
/**
 * 终端输出与外部命令的小工具。
 *
 * 这个项目是零依赖的，所以颜色自己拼、进度自己画，不引 chalk / ora。
 * 非 TTY（被 .app 的启动脚本调用、输出重定向到日志）时自动关闭颜色。
 */

const { spawn } = require('child_process');

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const code = (n) => (s) => (useColor ? `\x1b[${n}m${s}\x1b[0m` : String(s));
const c = {
  dim: code(2),
  bold: code(1),
  red: code(31),
  green: code(32),
  yellow: code(33),
  blue: code(34),
  cyan: code(36),
};

const out = (s = '') => process.stdout.write(String(s) + '\n');
const err = (s = '') => process.stderr.write(String(s) + '\n');

const log = (s = '') => out(s);
const ok = (s) => out(`${c.green('✔')} ${s}`);
const warn = (s) => out(`${c.yellow('!')} ${s}`);
const bad = (s) => out(`${c.red('✘')} ${s}`);
const info = (s) => out(`${c.blue('·')} ${s}`);
const step = (s) => out(`${c.cyan('→')} ${s}`);
const detail = (s) => out(`  ${c.dim(s)}`);

/** 章节小标题 */
const title = (s) => {
  out('');
  out(c.bold(s));
};

/**
 * 单行原地刷新的进度提示；不是 TTY 时退化成只打一行初始信息。
 * @returns {{set(t?: string): void, done(finalText?: string): void}}
 */
function spinner(label) {
  const tty = Boolean(process.stdout.isTTY);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const started = Date.now();
  let i = 0;
  let text = label;
  let timer = null;

  const render = () => {
    const secs = Math.floor((Date.now() - started) / 1000);
    const spin = useColor ? frames[i % frames.length] : '-';
    const tail = secs >= 2 ? ` ${c.dim(`${secs}s`)}` : '';
    process.stdout.write(`\r${spin} ${text}${tail}\x1b[K`);
    i += 1;
  };

  if (tty) {
    render();
    timer = setInterval(render, 90);
  } else {
    out(`${label}...`);
  }

  return {
    set(next) {
      if (next) text = next;
      if (tty) render();
    },
    done(finalText) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (tty) process.stdout.write('\r\x1b[K');
      if (finalText) out(finalText);
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 跑一个外部命令，收集 stdout/stderr。
 * 不抛异常，统一返回 { code, stdout, stderr }，上层自己判。
 */
function run(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message, spawnError: e });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    if (opts.timeout) {
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
      }, opts.timeout);
    }
    child.stdout.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}${e.message}`, spawnError: e });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: timedOut ? -2 : (code === null ? -1 : code), stdout, stderr, timedOut });
    });
  });
}

/** 需要「拿结果，失败就抛」的场景 */
async function must(cmd, args = [], label) {
  const r = await run(cmd, args);
  if (r.code !== 0) {
    const hint = (r.stderr || r.stdout || '').trim().split('\n').slice(0, 4).join('\n');
    throw new Error(`${label || cmd} 失败（退出码 ${r.code}）${hint ? `\n${hint}` : ''}`);
  }
  return r;
}

/** macOS 原生通知，用于 .app 静默启动时的反馈 */
function notify(text, { title: t = 'ApkStart', subtitle } = {}) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const parts = [`display notification "${esc(text)}" with title "${esc(t)}"`];
  if (subtitle) parts.push(`subtitle "${esc(subtitle)}"`);
  const script = parts.join(' ');
  return run('osascript', ['-e', script], { timeout: 5000 });
}

module.exports = {
  c, out, err, log, ok, warn, bad, info, step, detail, title,
  spinner, sleep, run, must, notify,
};
