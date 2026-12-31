import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
const ANOMALOUS_MINIMUM = 200;
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const ANSI_TOKEN_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/g;
const RESET = '\x1b[0m';

function createTheme(useColor) {
  const s = (code) => (useColor ? `\x1b[${code}m` : '');
  return {
    reset: s('0'),
    bold: s('1'),
    accent: s('38;2;56;189;248'),
    accentDeep: s('38;2;14;165;233'),
    border: s('38;2;51;65;85'),
    text: s('38;2;241;245;249'),
    subtle: s('38;2;148;163;184'),
    muted: s('38;2;100;116;139'),
    success: s('38;2;52;211;153'),
    warn: s('38;2;251;191;36'),
    error: s('38;2;248;113;113'),
    pillBg: s('48;2;18;44;62'),
  };
}

function codePointWidth(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x200b && cp <= 0x200d) ||
    cp === 0xfeff
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(str) {
  const plain = stripVTControlCharacters(String(str ?? ''));
  let width = 0;
  for (const ch of plain) {
    width += codePointWidth(ch.codePointAt(0));
  }
  return width;
}

function truncatePlain(str, maxWidth) {
  const text = String(str ?? '');
  if (maxWidth <= 0) return '';
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return '.'.repeat(maxWidth);
  const limit = maxWidth - 3;
  let out = '';
  let width = 0;
  for (const ch of text) {
    const cw = codePointWidth(ch.codePointAt(0));
    if (width + cw > limit) break;
    out += ch;
    width += cw;
  }
  return `${out}...`;
}

function clampAnsiLine(str, maxWidth) {
  const text = String(str ?? '');
  if (maxWidth <= 0) return '';
  if (displayWidth(text) <= maxWidth) return text;
  if (maxWidth <= 3) return '.'.repeat(maxWidth);
  const limit = maxWidth - 3;
  let out = '';
  let width = 0;
  let sawAnsi = false;
  let lastIndex = 0;
  ANSI_TOKEN_RE.lastIndex = 0;
  let match;
  let done = false;

  const appendSegment = (segment) => {
    for (const ch of segment) {
      const cw = codePointWidth(ch.codePointAt(0));
      if (width + cw > limit) {
        done = true;
        return;
      }
      out += ch;
      width += cw;
    }
  };

  while (!done && (match = ANSI_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendSegment(text.slice(lastIndex, match.index));
    }
    if (!done) {
      out += match[0];
      sawAnsi = true;
    }
    lastIndex = match.index + match[0].length;
  }
  if (!done && lastIndex < text.length) {
    appendSegment(text.slice(lastIndex));
  }
  return `${out}...${sawAnsi ? RESET : ''}`;
}

function padRight(str, targetWidth) {
  const w = displayWidth(str);
  return `${str}${' '.repeat(Math.max(0, targetWidth - w))}`;
}

function padLeft(str, targetWidth) {
  const w = displayWidth(str);
  return `${' '.repeat(Math.max(0, targetWidth - w))}${str}`;
}

function joinSpread(left, right, totalWidth, minGap = 2) {
  const lw = displayWidth(left);
  const rw = displayWidth(right);
  if (lw + minGap + rw <= totalWidth) {
    return `${left}${' '.repeat(totalWidth - lw - rw)}${right}`;
  }
  const availLeft = Math.max(8, totalWidth - rw - minGap);
  const clampedLeft = clampAnsiLine(left, availLeft);
  const gap = Math.max(1, totalWidth - displayWidth(clampedLeft) - rw);
  return `${clampedLeft}${' '.repeat(gap)}${right}`;
}

function cardTop(boxWidth, title, rightTag, borderColor, titleColor, t) {
  const cleanTitle = truncatePlain(title, Math.max(8, boxWidth - 10));
  const titleW = displayWidth(cleanTitle);
  let tag = rightTag ? String(rightTag) : '';
  let tagW = displayWidth(tag);
  if (tagW > 0 && boxWidth - 8 - titleW - tagW < 2) {
    const avail = boxWidth - 10 - titleW;
    if (avail >= 6) {
      tag = truncatePlain(tag, avail);
      tagW = displayWidth(tag);
    } else {
      tag = '';
      tagW = 0;
    }
  }
  if (tagW > 0) {
    const fill = Math.max(1, boxWidth - 8 - titleW - tagW);
    return `${borderColor}╭─ ${titleColor}${t.bold}${cleanTitle}${t.reset}${borderColor} ${'─'.repeat(fill)} ${t.muted}${tag}${t.reset}${borderColor} ─╮${t.reset}`;
  }
  const fill = Math.max(1, boxWidth - 6 - titleW);
  return `${borderColor}╭─ ${titleColor}${t.bold}${cleanTitle}${t.reset}${borderColor} ${'─'.repeat(fill)}─╮${t.reset}`;
}

function cardRow(innerWidth, content, borderColor, t) {
  const clamped = clampAnsiLine(content, innerWidth);
  const pad = Math.max(0, innerWidth - displayWidth(clamped));
  return `${borderColor}│${t.reset} ${clamped}${' '.repeat(pad)} ${borderColor}│${t.reset}`;
}

function cardBottom(boxWidth, borderColor, t) {
  return `${borderColor}╰${'─'.repeat(Math.max(0, boxWidth - 2))}╯${t.reset}`;
}

function wrapPlain(text, maxWidth) {
  const clean = String(text ?? '').replace(/\r?\n/g, ' ').trim();
  if (!clean) return [''];
  if (displayWidth(clean) <= maxWidth) return [clean];
  const lines = [];
  let line = '';
  let width = 0;
  for (const ch of clean) {
    const cw = codePointWidth(ch.codePointAt(0));
    if (width + cw > maxWidth && line) {
      lines.push(line);
      line = ch === ' ' ? '' : ch;
      width = ch === ' ' ? 0 : cw;
    } else {
      line += ch;
      width += cw;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function seconds(ms) {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function percentage(value) {
  return value == null ? '--' : `${(value * 100).toFixed(1)}%`;
}

function formatSpeed(sample, wide) {
  const throughput = sample?.throughput;
  if (!throughput) return '';
  const rate =
    throughput.tokensPerSecond === undefined
      ? ''
      : `${throughput.estimated ? '≈' : ''}${Math.round(throughput.tokensPerSecond)} tok/s`;
  const ttft = `TTFT ${seconds(throughput.ttftMs)}`;
  return wide || !rate ? [ttft, rate].filter(Boolean).join(' · ') : rate;
}

function localizeSampleError(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/[\u4e00-\u9fff]/.test(text)) return text;
  if (/^fetch failed$/i.test(text)) return '网络连接失败 (fetch failed)';
  if (/^Cancelled\.?$/i.test(text)) return '已取消';
  if (/^Cancelled before dispatch\.?$/i.test(text)) return '派发前已取消';
  const timeoutSse = /^Timed out after ([\d.]+)s waiting for the first SSE byte\.?$/i.exec(text);
  if (timeoutSse) return `首字响应超时（${timeoutSse[1]}s 内未收到流式首字节）`;
  const timeoutJson = /^Timed out after ([\d.]+)s waiting for the JSON response\.?$/i.exec(text);
  if (timeoutJson) return `响应超时（${timeoutJson[1]}s 内未收到完整回复）`;
  const tooFew = /^Too few valid numbers:\s*(\d+);\s*need at least\s*(\d+)\.?$/i.exec(text);
  if (tooFew) return `有效数字不足（仅收到 ${tooFew[1]} 个，至少需要 ${tooFew[2]} 个）`;
  if (/^Too few valid numbers\.?$/i.test(text)) return '有效数字不足';
  if (/^The model refused the request\.?$/i.test(text)) return '模型拒绝了本次采样请求';
  if (/^The server returned an empty SSE body\.?$/i.test(text)) return '服务端返回了空的 SSE 流';
  if (/^The server did not return valid JSON or SSE\.?$/i.test(text)) return '服务端未返回有效的 JSON 或 SSE 响应';
  const notComplete = /^The response did not complete \((.+)\)\.?$/i.exec(text);
  if (notComplete) return `响应未正常结束 (${notComplete[1]})`;
  const responsesFail = /^Responses request did not complete:\s*(.+?)\.?$/i.exec(text);
  if (responsesFail) return `Responses 请求未完成：${responsesFail[1]}`;
  const httpMatch = /^HTTP (\d+):\s*(.*)$/i.exec(text);
  if (httpMatch) {
    return httpMatch[2] ? `HTTP ${httpMatch[1]}：${httpMatch[2]}` : `HTTP ${httpMatch[1]} 请求失败`;
  }
  return text;
}

function localizeRoundError(raw, analysis) {
  if (analysis?.decision === 'not_model') {
    return '采样数字分布不符合语言模型特征（可能由程序生成、排序或打乱），未生成排名。';
  }
  if (analysis?.decision === 'unscorable') {
    return `有效样本不足（收到 ${analysis.used_outputs}/3 条），至少需要 3 条有效样本。`;
  }
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/[\u4e00-\u9fff]/.test(text)) return text;
  if (/^No valid samples\. This round cannot be scored\.?$/i.test(text)) {
    return '本轮没有有效样本，无法评分。';
  }
  const strictMatch = /^Strict mode requires 3\/3 successful samples; received (\d+)\/3\.?$/i.exec(text);
  if (strictMatch) {
    return `严格模式要求 3/3 条样本全部成功，当前仅收到 ${strictMatch[1]}/3 条。`;
  }
  if (/^Cancelled\. This round was not scored\.?$/i.test(text)) {
    return '检测已取消，本轮未参与评分。';
  }
  if (/^Scoring failed\./i.test(text)) {
    return '评分计算失败，请检查参考指纹库与检测器文件是否完整。';
  }
  return text;
}

function diagnoseFailure(round, proxyEnabled) {
  const errors = (round?.samples ?? []).map((s) => String(s.error ?? '')).filter(Boolean);
  if (!errors.length) return '';
  const combined = errors.join(' | ');
  if (/登录已失效|401|Unauthorized/i.test(combined)) {
    return 'Codex ChatGPT 登录态可能已过期，请先运行 codex login 刷新登录后重试。';
  }
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|TLS|certificate/i.test(combined)) {
    return proxyEnabled
      ? '检测到网络请求失败，当前已启用 Node 环境代理 (--use-env-proxy)，请检查网络连接或代理环境变量配置。'
      : '检测到网络请求失败，请检查网络连接或系统/环境变量代理设置后重试。';
  }
  if (/HTTP 429|rate limit|Too Many Requests/i.test(combined)) {
    return '触发接口限流 (HTTP 429)，建议稍后重试或降低并发/轮次。';
  }
  if (/Timed out/i.test(combined)) {
    return '等待模型首字响应超时，请检查网络延迟或通过 -TimeoutSeconds 调大超时上限。';
  }
  if (/Too few valid numbers/i.test(combined)) {
    return '模型输出的有效数字数量不足，可重新运行或调整思考强度后再试。';
  }
  if (/refused/i.test(combined)) {
    return '模型拒绝了本轮采样题目，重新运行抽取新题目通常可恢复。';
  }
  return '';
}

function anomalousIndices(texts, parseNumbers) {
  const indices = [];
  texts.forEach((text, index) => {
    const numbers = parseNumbers(text);
    if (numbers.length && Math.min(...numbers) >= ANOMALOUS_MINIMUM) {
      indices.push(index);
    }
  });
  return indices;
}

function modelHeadline(state) {
  const scored = state.rounds.filter((round) => round.analysis?.results.length);
  if (!scored.length) {
    return {
      label: state.cancelled ? '已取消' : '未评分',
      probability: null,
      scored: 0,
      total: state.total,
    };
  }
  const counts = new Map();
  for (const round of scored) {
    const name = round.analysis.prediction_name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const wins = Math.max(...counts.values());
  const leaders = [...counts.keys()].filter((name) => counts.get(name) === wins);
  return {
    label: leaders.join('、'),
    tied: leaders.length > 1,
    wins,
    probability: scored.length === 1 ? scored[0].analysis.probability : null,
    scored: scored.length,
    total: state.total,
  };
}

function renderEarlyErrorPanel(message) {
  const useRich = Boolean(process.stderr.isTTY) && !process.env.CI && process.env.TERM !== 'dumb' && !process.env.NO_COLOR;
  if (!useRich) {
    console.error(message);
    return;
  }
  const t = createTheme(true);
  const cols = process.stderr.columns || 96;
  const indent = cols >= 62 ? '  ' : '';
  const boxWidth = Math.max(12, Math.min(cols - 1 - indent.length, 84));
  const inner = boxWidth - 4;
  const wrapped = wrapPlain(message, Math.max(16, inner - 2));
  const lines = [
    '',
    `${indent}${cardTop(boxWidth, '✕ 无法启动检测', '登录与连接检查', t.error, t.error, t)}`,
    `${indent}${cardRow(inner, '', t.error, t)}`,
    ...wrapped.map((line) => `${indent}${cardRow(inner, ` ${t.error}${line}${t.reset}`, t.error, t)}`),
    `${indent}${cardRow(inner, '', t.error, t)}`,
    `${indent}${cardBottom(boxWidth, t.error, t)}`,
    '',
  ];
  process.stderr.write(`${lines.map((line) => clampAnsiLine(line, cols - 1)).join('\n')}\n`);
}

function createChineseDisplay(options, bankSize, cancel, engine, token) {
  const initialState = () => ({ rounds: [], total: options.repeat, startedAt: Date.now(), cancelled: false });
  let state = initialState();
  let batch;
  let savedPath;
  let fatalMessage;
  let prevLineCount = 0;
  let cursorHidden = false;
  let timer;
  let stdinCleanup;
  let resizeListener;
  const settled = new Set();

  const terminal = Boolean(process.stdout.isTTY) && !process.env.CI && process.env.TERM !== 'dumb';
  const useColor = terminal && !process.env.NO_COLOR;
  const t = createTheme(useColor);
  const proxyEnabled = process.execArgv.includes('--use-env-proxy') || process.env.NODE_USE_ENV_PROXY === '1';
  const nodeVersion = process.env.CODEX_FPD_NODE_VERSION || process.versions.node;
  const nodeSource = process.env.CODEX_FPD_NODE_SOURCE;
  const nodeTag = nodeSource ? `Node ${nodeVersion} (${nodeSource})` : `Node ${nodeVersion}`;

  const safe = (value) => {
    let text = String(value ?? '');
    if (token) text = text.replaceAll(token, '[REDACTED]');
    if (options.config.apiKey) text = text.replaceAll(options.config.apiKey, '[REDACTED]');
    return engine.cleanText(text);
  };

  const prefix = () => (batch ? `[${safe(batch.model)}] ` : '');

  const restoreCursor = () => {
    if (cursorHidden) {
      process.stdout.write('\x1b[?25h');
      cursorHidden = false;
    }
  };

  const onProcessExit = () => restoreCursor();

  const buildLines = (now, live = false) => {
    const cols = process.stdout.columns || 96;
    const rows = process.stdout.rows || 40;
    const compact = rows < 32;
    const indent = cols >= 62 ? '  ' : '';
    const boxWidth = Math.max(12, Math.min(cols - 1 - indent.length, 84));
    const inner = boxWidth - 4;

    const done = batch ? Boolean(batch.finishedAt) : Boolean(state.finishedAt);
    const activeModel = batch?.model ?? options.config.model;
    const latest = state.rounds.at(-1);
    const completed = state.rounds.filter((r) => r.finishedAt).length;
    const scored = state.rounds.filter((r) => r.analysis?.results.length).length;
    const elapsed = seconds((state.finishedAt ?? now) - state.startedAt);
    const batchElapsed = batch ? seconds((batch.finishedAt ?? now) - batch.startedAt) : elapsed;
    const batchScored = batch
      ? batch.entries.filter(({ state: entry }) => entry.rounds.some((r) => r.analysis?.results.length)).length
      : 0;
    const spinner = SPINNER_FRAMES[Math.floor(now / 100) % SPINNER_FRAMES.length];
    const history = state.rounds.filter((r) => r.finishedAt);
    const visibleHistory = history.slice(compact ? -3 : -5);
    const anomalous =
      latest?.analysis?.results.length || latest?.analysis?.decision === 'not_model'
        ? anomalousIndices(latest.outputs.map((o) => o.text), engine.parseNumbers)
        : [];

    const lines = [''];
    const progress = [];
    const addNote = (text, color = t.muted) => {
      for (const line of wrapPlain(text, boxWidth)) lines.push(`${indent}${color}${line}${t.reset}`);
    };

    // 1. Unified Header Card
    lines.push(`${indent}${cardTop(boxWidth, '◈ CODEX 模型指纹检测', nodeTag, t.accentDeep, t.accent, t)}`);

    const headlineLeftParts = [`${t.text}${t.bold}${safe(activeModel)}${t.reset}`];
    if (options.config.effort) {
      headlineLeftParts.push(`${t.pillBg}${t.accent} 思考强度 ${safe(options.config.effort)} ${t.reset}`);
    }
    if (batch) {
      headlineLeftParts.push(`${t.muted}模型 ${batch.index}/${batch.total}${t.reset}`);
    }
    const headlineRight = proxyEnabled
      ? `${t.success}跟随环境代理设置${t.reset}`
      : `${t.muted}直连官方端点${t.reset}`;
    const headlineLeft = headlineLeftParts.join('  ');
    if (displayWidth(headlineLeft) + displayWidth(headlineRight) + 4 <= inner) {
      lines.push(`${indent}${cardRow(inner, ` ${joinSpread(headlineLeft, headlineRight, inner - 2)}`, t.accentDeep, t)}`);
    } else {
      let row = headlineLeftParts[0];
      for (const part of [...headlineLeftParts.slice(1), headlineRight]) {
        if (displayWidth(row) + 2 + displayWidth(part) <= inner) {
          row += `  ${part}`;
        } else {
          lines.push(`${indent}${cardRow(inner, row, t.accentDeep, t)}`);
          row = part;
        }
      }
      lines.push(`${indent}${cardRow(inner, row, t.accentDeep, t)}`);
    }

    const planned = options.count * options.repeat * options.models.length;
    const maxRequests = planned * (1 + options.retries);
    const modeLabel = options.strict ? '严格模式' : '宽松模式';
    const paramMeta = `每轮 ${options.count} 条 · 共 ${options.repeat} 轮 · 并发 ${options.parallel} · ${modeLabel} · ${bankSize} 个参考模型`;
    const addCardText = (text, color, border = t.accentDeep) => {
      let row = '';
      for (const part of text.split(' · ')) {
        if (row && displayWidth(row + ' · ' + part) >= inner) {
          lines.push(`${indent}${cardRow(inner, ' ' + color + row + t.reset, border, t)}`);
          row = '';
        }
        row = row ? row + ' · ' + part : part;
        if (displayWidth(row) >= inner) {
          for (const line of wrapPlain(row, inner - 1)) {
            lines.push(`${indent}${cardRow(inner, ' ' + color + line + t.reset, border, t)}`);
          }
          row = '';
        }
      }
      if (row) lines.push(`${indent}${cardRow(inner, ' ' + color + row + t.reset, border, t)}`);
    };
    addCardText(paramMeta, t.subtle);
    const budget = `计划采样 ${planned} 条 · 每条最多重试 ${options.retries} 次 · 最多请求 ${maxRequests} 次`;
    addCardText(budget, t.subtle);

    const reportText = options.output ? `输出报告 ${safe(options.output)}` : '仅终端显示，不保存报告';
    const transportText = `ChatGPT 登录 · 官方端点 (${options.config.stream ? 'SSE' : 'JSON'}) · ${reportText}`;
    addCardText(transportText, t.muted);
    if (options.count < 3) {
      addCardText('▲ 每轮少于 3 条时仅显示候选排名，不提供参考置信度', t.warn);
    }
    lines.push(`${indent}${cardBottom(boxWidth, t.accentDeep, t)}`);
    lines.push('');

    // 2. Execution Status Line
    let statusIcon;
    let statusText;
    let statusColor;
    if (fatalMessage) {
      statusIcon = '✕';
      statusText = '检测中止';
      statusColor = t.error;
    } else if (state.cancelled) {
      statusIcon = '○';
      statusText = '已取消';
      statusColor = t.warn;
    } else if (!done) {
      statusIcon = spinner;
      statusText = '正在检测';
      statusColor = t.accent;
    } else if (batch ? batchScored > 0 : scored > 0) {
      statusIcon = '●';
      statusText = '检测完成';
      statusColor = t.success;
    } else {
      statusIcon = '▲';
      statusText = '本轮无法评分';
      statusColor = t.warn;
    }
    const roundTag = `${t.muted}第 ${latest?.index ?? 1}/${state.total} 轮${t.reset}`;
    const statusLeft = `${statusColor}${t.bold}${statusIcon} ${statusText}${t.reset}  ${t.border}·${t.reset}  ${roundTag}`;
    const statusRight = `${t.subtle}${elapsed}${t.reset}`;
    const statusLine = `${indent}${joinSpread(statusLeft, statusRight, boxWidth)}`;
    lines.push(statusLine);

    const timeoutSec = options.timeoutMs / 1000;
    const deadlineText = options.config.stream
      ? `首字节超时 ${timeoutSec}s · 收到 SSE 首字节后不设总时长上限`
      : `整包超时 ${timeoutSec}s · 包含完整 JSON 响应时间`;
    addNote(deadlineText);

    // 3. Live Sample Telemetry
    if (latest) {
      lines.push('');
      lines.push(`${indent}${t.accent}${t.bold}${done ? '采样明细' : '采样进度'}${t.reset}`);
      const showBar = boxWidth >= 66;
      const barWidth = boxWidth >= 78 ? 16 : 10;

      latest.samples.forEach((sample, index) => {
        const retry = sample.previousAttempts?.length ?? 0;
        const retrying = !latest.finishedAt && sample.state === 'failed' && retry < options.retries;
        const active = retrying || sample.state === 'waiting' || sample.state === 'streaming';
        const warning = anomalous.includes(index);

        let stateLabel;
        let stateGlyph;
        let stateColor;
        if (retrying) {
          stateLabel = '准备重试';
          stateGlyph = spinner;
          stateColor = t.warn;
        } else if (warning) {
          stateLabel = '分布异常';
          stateGlyph = '!';
          stateColor = t.warn;
        } else if (sample.state === 'queued') {
          stateLabel = '排队中';
          stateGlyph = '·';
          stateColor = t.muted;
        } else if (sample.state === 'waiting') {
          stateLabel = '等待首字';
          stateGlyph = spinner;
          stateColor = t.warn;
        } else if (sample.state === 'streaming') {
          stateLabel = '流式接收';
          stateGlyph = spinner;
          stateColor = t.accent;
        } else if (sample.state === 'complete') {
          stateLabel = '已完成';
          stateGlyph = '✓';
          stateColor = t.success;
        } else if (sample.state === 'truncated') {
          stateLabel = '已达标';
          stateGlyph = '✓';
          stateColor = t.success;
        } else if (sample.state === 'cancelled') {
          stateLabel = '已取消';
          stateGlyph = '○';
          stateColor = t.warn;
        } else {
          stateLabel = '失败';
          stateGlyph = '✕';
          stateColor = t.error;
        }

        const idxCol = padRight(`${t.muted}#${index + 1}${t.reset}`, 4);
        const statusCol = padRight(`${stateColor}${stateGlyph} ${stateLabel}${t.reset}`, 12);
        const filled = sample.expectedCount > 0 ? Math.min(barWidth, Math.round((barWidth * sample.count) / sample.expectedCount)) : 0;
        const barCol = showBar
          ? `${stateColor}${'━'.repeat(filled)}${t.border}${'─'.repeat(Math.max(0, barWidth - filled))}${t.reset}  `
          : '';
        const countStyled = `${sample.count > 0 ? t.text : t.muted}${sample.count}${t.reset}${t.muted}/${sample.expectedCount}${t.reset}`;
        const countCol = padLeft(countStyled, 8);

        const rightMetaParts = [];
        if (retry > 0 && !retrying) rightMetaParts.push(`重试 ${retry} 次`);
        if (!active && sample.throughput) {
          const sp = formatSpeed(sample, boxWidth >= 74);
          if (sp) rightMetaParts.push(sp);
        }
        const elapsedSample = sample.startedAt ? seconds((sample.finishedAt ?? now) - sample.startedAt) : '--';
        rightMetaParts.push(elapsedSample);
        const rightMeta = rightMetaParts.join(' · ');

        const leftRow = `${idxCol}${statusCol}${barCol}${countCol}`;
        progress.push(`${indent}${leftRow}`);
        if (displayWidth(leftRow) + displayWidth(rightMeta) + 2 > boxWidth) {
          lines.push(`${indent}${leftRow}`);
          for (const line of wrapPlain(rightMeta, boxWidth - 4)) {
            lines.push(`${indent}    ${t.muted}${line}${t.reset}`);
          }
        } else {
          lines.push(`${indent}${joinSpread(leftRow, t.muted + rightMeta + t.reset, boxWidth)}`);
        }

        if (sample.error) {
          const localizedErr = localizeSampleError(safe(sample.error));
          const retryPrefix = retrying ? `1 秒后第 ${retry + 1}/${options.retries} 次重试 · ` : '';
          const errColor = retrying ? t.warn : t.error;
          lines.push(`${indent}    ${errColor}└ ${retryPrefix}${localizedErr}${t.reset}`);
        }
        if (warning) {
          lines.push(`${indent}    ${t.warn}└ 分布异常：全部输出数字均 >= ${ANOMALOUS_MINIMUM}，结果不可靠${t.reset}`);
        }
      });
    }

    // 4. Round Error & Actionable Diagnosis
    if (latest?.error) {
      lines.push('');
      const localizedRoundErr = localizeRoundError(safe(latest.error), latest.analysis);
      const diagLines = wrapPlain(localizedRoundErr, Math.max(20, boxWidth - 10));
      diagLines.forEach((dl, i) => {
        const prefixLabel = i === 0 ? `${t.warn}${t.bold}诊断${t.reset}  ` : '      ';
        lines.push(`${indent}${t.warn}│${t.reset} ${prefixLabel}${t.text}${dl}${t.reset}`);
      });
      const hint = diagnoseFailure(latest, proxyEnabled);
      if (hint) {
        const hintLines = wrapPlain(hint, Math.max(20, boxWidth - 10));
        hintLines.forEach((hl, i) => {
          const prefixLabel = i === 0 ? `${t.subtle}建议${t.reset}  ` : '      ';
          lines.push(`${indent}${t.border}│${t.reset} ${prefixLabel}${t.subtle}${hl}${t.reset}`);
        });
      }
    }

    if (anomalous.length > 0) {
      lines.push('');
      const sampleList = anomalous.map((i) => `#${i + 1}`).join('、');
      const actionHint = options.challenges ? '请替换 --challenges 文件中对应题目' : '请重新运行抽取新题目';
      const warnText = `样本 ${sampleList} 出现异常数字分布，本次结果不可靠（由题目诱发，${actionHint}）。`;
      for (const wl of wrapPlain(warnText, Math.max(20, boxWidth - 4))) {
        lines.push(`${indent}${t.warn}▲ ${wl}${t.reset}`);
      }
    }

    // 5. Verdict Callout + Ranked Candidates Table
    if (latest?.analysis && latest.analysis.results.length > 0) {
      const analysis = latest.analysis;
      const calibrated = analysis.probability_status === 'reference_calibrated';
      const isPartial = analysis.decision === 'partial';
      const topRow = analysis.results[0];
      const badge = isPartial ? '部分排名' : calibrated ? '校准排名' : '未校准排名';
      const verdictBorder = isPartial ? t.warn : t.success;
      const verdictTitleColor = isPartial ? t.warn : t.success;

      lines.push('');
      lines.push(`${indent}${cardTop(boxWidth, '检测结论', badge, verdictBorder, verdictTitleColor, t)}`);
      const winnerName = safe(analysis.prediction_name);
      const topLeft = ` ${t.muted}最可能模型${t.reset}  ${t.text}${t.bold}${winnerName}${t.reset}`;
      const topRight =
        topRow?.probability != null
          ? `${t.success}${t.bold}${percentage(topRow.probability)}${t.reset} `
          : `${t.warn}无置信度${t.reset} `;
      if (displayWidth(topLeft) + displayWidth(topRight) + 2 <= inner) {
        lines.push(`${indent}${cardRow(inner, joinSpread(topLeft, topRight, inner), verdictBorder, t)}`);
      } else {
        for (const line of wrapPlain(winnerName, inner)) {
          lines.push(`${indent}${cardRow(inner, t.text + t.bold + line + t.reset, verdictBorder, t)}`);
        }
        lines.push(`${indent}${cardRow(inner, topRight, verdictBorder, t)}`);
      }

      const basisText = isPartial
        ? `基于 ${analysis.used_outputs}/3 条有效样本（少于 3 条仅显示候选排名，不提供置信度）`
        : `基于 ${analysis.used_outputs}/3 条有效样本与 ${bankSize} 个参考模型指纹比对`;
      addCardText(`判定依据    ${basisText}`, t.subtle, verdictBorder);
      lines.push(`${indent}${cardBottom(boxWidth, verdictBorder, t)}`);

      lines.push('');
      lines.push(`${indent}${t.accent}${t.bold}候选排名${t.reset}`);
      const showProbBar = calibrated && !isPartial && boxWidth >= 70;
      const probBarW = boxWidth >= 80 ? 16 : 12;
      const rankColW = 4;
      const confColW = 10;
      const scoreColW = boxWidth >= 37 ? 9 : 0;
      const barBlockW = showProbBar ? probBarW + 2 : 0;
      const modelColW = boxWidth - rankColW - barBlockW - confColW - scoreColW;

      const headerLine =
        padRight(`${t.muted}#${t.reset}`, rankColW) +
        padRight(`${t.muted}候选模型${t.reset}`, modelColW) +
        (showProbBar ? padRight(`${t.muted}置信度分布${t.reset}`, barBlockW) : '') +
        padLeft(`${t.muted}置信度${t.reset}`, confColW) +
        (scoreColW ? padLeft(`${t.muted}得分${t.reset}`, scoreColW) : '');
      if (modelColW >= 10) lines.push(`${indent}${headerLine}`);
      lines.push(`${indent}${t.border}${'─'.repeat(boxWidth)}${t.reset}`);

      const maxRows = compact ? 3 : 5;
      analysis.results.slice(0, maxRows).forEach((row, index) => {
        const isTop = index === 0;
        const rankCell = padRight(`${isTop ? `${t.accent}${t.bold}` : t.muted}${index + 1}${t.reset}`, rankColW);
        const nameText = safe(row.display_name);
        if (displayWidth(nameText) + 1 > modelColW || modelColW < 10) {
          lines.push(`${indent}${rankCell}${t.subtle}${percentage(row.probability)}${t.reset}`);
          for (const line of wrapPlain(nameText, boxWidth - rankColW)) {
            lines.push(`${indent}    ${t.text}${line}${t.reset}`);
          }
          return;
        }
        const nameCell = padRight(`${isTop ? `${t.text}${t.bold}` : t.text}${nameText}${t.reset}`, modelColW);
        let barCell = '';
        if (showProbBar) {
          const prob = Math.max(0, Math.min(1, row.probability ?? 0));
          const filled = Math.round(prob * probBarW);
          const barColor = isTop ? t.success : t.accent;
          barCell = `${barColor}${'█'.repeat(filled)}${t.border}${'░'.repeat(Math.max(0, probBarW - filled))}${t.reset}  `;
        }
        const confCell = padLeft(
          `${isTop && row.probability != null ? `${t.success}${t.bold}` : t.subtle}${percentage(row.probability)}${t.reset}`,
          confColW
        );
        const scoreCell = scoreColW ? padLeft(`${isTop ? t.text : t.subtle}${row.score.toFixed(3)}${t.reset}`, scoreColW) : '';
        lines.push(`${indent}${rankCell}${nameCell}${barCell}${confCell}${scoreCell}`);
      });

      const footNote = isPartial
        ? '说明  当前为部分样本排名，置信度需满 3 条有效样本才可计算。'
        : calibrated
          ? '说明  置信度为参考库内的相对概率，仅供参考，不构成绝对身份证明。'
          : '说明  当前检测器未包含校准参数，暂不提供置信度。';
      addNote(footNote);
    }

    // 6. Multi-Round History & Consensus
    if (state.total > 1 && history.length > 0) {
      lines.push('');
      const historyTitle = `已完成 ${completed}/${state.total} 轮 · 已评分 ${scored} 轮`;
      lines.push(`${indent}${t.accent}${t.bold}轮次汇总${t.reset}`);
      addNote(historyTitle);
      const rIdxW = 5;
      const rSampleW = boxWidth >= 38 ? 9 : 0;
      const rConfW = 10;
      const rModelW = boxWidth - rIdxW - rSampleW - rConfW;
      lines.push(
        `${indent}${padRight(`${t.muted}#${t.reset}`, rIdxW)}${padRight(`${t.muted}领先候选模型${t.reset}`, rModelW)}${rSampleW ? padLeft(`${t.muted}有效样本${t.reset}`, rSampleW) : ''}${padLeft(`${t.muted}置信度${t.reset}`, rConfW)}`
      );
      lines.push(`${indent}${t.border}${'─'.repeat(boxWidth)}${t.reset}`);
      for (const round of visibleHistory) {
        const label = safe(round.analysis?.prediction_name || '未评分');
        const labelColor = round.error ? t.warn : t.text;
        const okCount = round.samples.filter(engine.acceptedSample).length;
        lines.push(
          `${indent}${padRight(`${t.muted}#${round.index}${t.reset}`, rIdxW)}` +
            `${padRight(`${labelColor}${truncatePlain(label, Math.max(8, rModelW - 2))}${t.reset}`, rModelW)}` +
            (rSampleW ? padLeft(`${t.subtle}${okCount}/${round.samples.length}${t.reset}`, rSampleW) : '') +
            `${padLeft(`${t.subtle}${percentage(round.analysis?.probability)}${t.reset}`, rConfW)}`
        );
      }
      if (history.length > visibleHistory.length) {
        addNote(`仅显示最近 ${visibleHistory.length} 轮，使用 -Output 可保存全部轮次结果。`);
      }
      if (done && scored) {
        const summary = modelHeadline(state);
        const leadLabel = summary.tied ? '并列领先' : '领先轮次最多';
        lines.push(`${indent}${t.subtle}${leadLabel} · ${summary.wins}/${scored} 轮领先${t.reset}`);
        for (const line of wrapPlain(safe(summary.label), boxWidth)) {
          lines.push(`${indent}${t.success}${t.bold}${line}${t.reset}`);
        }
      }
    }

    // 7. Multi-Model Batch Table
    if (batch && batch.entries.length > 0) {
      lines.push('');
      lines.push(
        `${indent}${t.accent}${t.bold}批量模型汇总${t.reset}  ${t.muted}· 已完成 ${batch.entries.length}/${batch.total} · 已评分 ${batchScored}${t.reset}`
      );
      const bIdxW = 4;
      const bScoreW = 10;
      const bHalfW = Math.max(10, Math.floor((boxWidth - bIdxW - bScoreW) / 2));
      const bPredW = Math.max(10, boxWidth - bIdxW - bScoreW - bHalfW);
      batch.entries.forEach((entry, index) => {
        const summary = modelHeadline(entry.state);
        const metric = summary.total > 1 ? `${summary.scored}/${summary.total} 轮` : percentage(summary.probability);
        const label = summary.tied ? '并列领先' : safe(summary.label);
        lines.push(
          `${indent}${padRight(`${t.muted}#${index + 1}${t.reset}`, bIdxW)}` +
            `${padRight(`${t.text}${t.bold}${truncatePlain(safe(entry.model), Math.max(6, bHalfW - 2))}${t.reset}`, bHalfW)}` +
            `${padRight(`${summary.scored ? t.subtle : t.warn}${truncatePlain(label, Math.max(6, bPredW - 2))}${t.reset}`, bPredW)}` +
            `${padLeft(`${t.subtle}${metric}${t.reset}`, bScoreW)}`
        );
        if (summary.tied) {
          for (const line of wrapPlain(safe(summary.label), boxWidth - 4)) {
            lines.push(`${indent}    ${t.subtle}${line}${t.reset}`);
          }
        }
      });
    }

    // 8. Footer
    lines.push('');
    if (fatalMessage) {
      for (const fl of wrapPlain(safe(fatalMessage), Math.max(20, boxWidth - 4))) {
        lines.push(`${indent}${t.error}✕ ${fl}${t.reset}`);
      }
    }
    if (savedPath) {
      lines.push(`${indent}${t.success}✓ 报告已保存${t.reset}  ${t.text}${safe(savedPath)}${t.reset}`);
    }
    const footerText = done
      ? batch
        ? `已完成评分 ${batchScored}/${batch.total} 个模型 · 总耗时 ${batchElapsed} · 指纹引擎 lmfpd (lm.ikale.io)`
        : `已完成评分 ${scored}/${state.total} 轮 · 总耗时 ${elapsed} · 指纹引擎 lmfpd (lm.ikale.io)`
      : 'q / Ctrl+C 取消检测 · 每轮需等待全部采样请求完成';
    addNote(footerText);

    const available = Math.max(1, rows - 1);
    if (live && lines.length > available) {
      // 优先保留每条采样，窗口变矮时先收起说明和历史，结束时仍展示完整报告。
      const packed = lines.filter(Boolean);
      if (packed.length <= available) return packed.map((line) => clampAnsiLine(line, cols - 1));
      const brief = [`${indent}${t.bold}${safe(activeModel)}${t.reset}`, statusLine];
      const costLines = wrapPlain(budget, boxWidth);
      if (brief.length + costLines.length + progress.length < available) {
        for (const line of costLines) brief.push(`${indent}${t.subtle}${line}${t.reset}`);
      }
      brief.push(...progress);
      if (brief.length < available) brief.push(`${indent}${t.muted}q / Ctrl+C 取消检测${t.reset}`);
      return brief.slice(-available).map((line) => clampAnsiLine(line, cols - 1));
    }
    const maxLineCols = cols - 1;
    return lines.map((line) => clampAnsiLine(line, maxLineCols));
  };

  let lastPaintAt = 0;

  const paintTerminal = (force = false, final = false) => {
    if (!terminal) return;
    const now = Date.now();
    if (!force && now - lastPaintAt < 80) return;
    lastPaintAt = now;
    if (!cursorHidden) {
      process.stdout.write('\x1b[?25l');
      cursorHidden = true;
    }
    const lines = buildLines(now, !final);
    let buf = '\x1b[?2026h';
    if (prevLineCount > 0) {
      buf += `\x1b[${prevLineCount}F`;
    }
    for (const line of lines) {
      buf += `${line}\x1b[K\n`;
    }
    buf += '\x1b[J\x1b[?2026l';
    process.stdout.write(buf);
    prevLineCount = lines.length;
  };

  if (terminal) {
    process.on('exit', onProcessExit);
    if (process.stdin.isTTY) {
      const wasRaw = Boolean(process.stdin.isRaw);
      const onData = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (text.includes('\x03') || text.includes('q') || text.includes('Q')) {
          cancel();
        }
      };
      try {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', onData);
        stdinCleanup = () => {
          process.stdin.off('data', onData);
          try {
            process.stdin.setRawMode(wasRaw);
          } catch {}
          process.stdin.pause();
        };
      } catch {}
    }
    resizeListener = () => paintTerminal(true);
    process.stdout.on('resize', resizeListener);
    timer = setInterval(() => paintTerminal(true), 100);
    timer.unref?.();
    paintTerminal(true);
  }

  return {
    setBatch(next) {
      if (next.index !== batch?.index) {
        state = initialState();
        settled.clear();
      }
      batch = { ...next, entries: [...next.entries] };
      if (terminal) paintTerminal(true);
    },
    update(next) {
      state = next;
      if (!terminal) {
        const round = state.rounds.at(-1);
        round?.samples.forEach((sample, index) => {
          const retry = sample.previousAttempts?.length ?? 0;
          const id = `${round.index}:${index}:${retry}`;
          if (!sample.finishedAt || settled.has(id)) return;
          settled.add(id);
          const attempt = retry ? ` (重试 ${retry}/${options.retries})` : '';
          const stateText =
            sample.state === 'complete'
              ? '已完成'
              : sample.state === 'truncated'
                ? '已达标'
                : sample.state === 'cancelled'
                  ? '已取消'
                  : '失败';
          const sp = sample.throughput ? ` · ${formatSpeed(sample, true)}` : '';
          const err = sample.error ? ` · ${localizeSampleError(safe(sample.error))}` : '';
          process.stderr.write(
            `${prefix()}[第 ${round.index}/${state.total} 轮] 样本 #${index + 1}${attempt}: ${stateText} (${sample.count}/${sample.expectedCount})${sp}${err}\n`
          );
        });
        if (round?.finishedAt && !settled.has(`${round.index}`)) {
          settled.add(`${round.index}`);
          const analysis = round.analysis?.results.length ? round.analysis : undefined;
          const summary = analysis
            ? `领先候选: ${safe(analysis.prediction_name)} · ${percentage(analysis.probability)}`
            : `未评分: ${localizeRoundError(safe(round.error ?? ''), round.analysis)}`;
          process.stderr.write(`${prefix()}[第 ${round.index}/${state.total} 轮] ${summary}\n`);
        }
      }
      if (terminal) paintTerminal(false);
    },
    async finish(saved, fatal) {
      savedPath = saved;
      fatalMessage = fatal;
      state = { ...state, finishedAt: state.finishedAt ?? Date.now() };
      if (batch) batch = { ...batch, finishedAt: batch.finishedAt ?? Date.now() };
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (resizeListener) {
        process.stdout.off('resize', resizeListener);
        resizeListener = undefined;
      }
      if (stdinCleanup) {
        stdinCleanup();
        stdinCleanup = undefined;
      }
      if (terminal) {
        paintTerminal(true, true);
        restoreCursor();
        process.off('exit', onProcessExit);
      } else {
        const lines = buildLines(Date.now());
        process.stdout.write(`${lines.join('\n')}\n`);
      }
    },
  };
}

async function loadLmfpdEngine(cliUrl) {
  try {
    const fpdText = readFileSync(fileURLToPath(cliUrl), 'utf8');
    const detectMatch = /import\s*\(\s*["'](\.\/detect-[^"']+\.js)["']\s*\)/.exec(fpdText);
    if (!detectMatch) return null;
    const detectUrl = new URL(detectMatch[1], cliUrl);
    const detectText = readFileSync(fileURLToPath(detectUrl), 'utf8');
    const chunkSpecs = new Set();
    for (const match of detectText.matchAll(/from\s*["'](\.\/[^"']+\.js)["']/g)) {
      chunkSpecs.add(match[1]);
    }
    if (!chunkSpecs.size) return null;
    const modules = await Promise.all([...chunkSpecs].map((spec) => import(new URL(spec, detectUrl).href)));
    const merged = {};
    for (const mod of modules) {
      Object.assign(merged, mod);
    }
    const required = [
      'parseNumbers',
      'supportsSharedDetector',
      'runDetection',
      'readJson',
      'readDetector',
      'loadChallenges',
      'serializeResult',
      'serializeMultiResult',
      'parseOptions',
      'requestEndpoint',
      'acceptedSample',
      'cleanText',
      'errorMessage',
      'requestSample',
    ];
    if (!required.every((key) => typeof merged[key] === 'function')) {
      return null;
    }
    return merged;
  } catch {
    return null;
  }
}

function createRetryingRequest(retries, engine) {
  if (!retries) return engine.requestSample;
  return async (options, challenge, signal, update) => {
    let previousAttempts = [];
    const withHistory = (sample) => (previousAttempts.length ? { ...sample, previousAttempts } : sample);
    while (true) {
      const sample = await engine.requestSample(options, challenge, signal, (current) => update(withHistory(current)));
      if (engine.acceptedSample(sample) || sample.state === 'cancelled' || signal.aborted || previousAttempts.length >= retries) {
        return withHistory(sample);
      }
      try {
        await delay(1000, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
      if (signal.aborted) return withHistory(sample);
      previousAttempts = [...previousAttempts, sample];
    }
  };
}

async function runNativeLmfpd(cliUrl, forwardedArgs, showFallbackNote) {
  if (showFallbackNote) {
    const nodeVersion = process.env.CODEX_FPD_NODE_VERSION || process.versions.node;
    const nodeSource = process.env.CODEX_FPD_NODE_SOURCE;
    const nodeLabel = nodeSource ? `Node ${nodeVersion} (${nodeSource})` : `Node ${nodeVersion}`;
    process.stdout.write(`Codex 模型指纹检测 · ${nodeLabel} · 使用当前 Codex ChatGPT 登录访问官方端点\n\n`);
  }
  process.argv = [process.execPath, fileURLToPath(cliUrl), ...forwardedArgs];
  await import(cliUrl.href);
}

async function runChineseDetection(engine, cliUrl, options, token) {
  let display;
  const abort = new AbortController();
  const cancel = () => abort.abort();
  const terminate = () => {
    process.exitCode = 143;
    abort.abort();
  };

  try {
    for (const model of options.models) {
      engine.requestEndpoint({ ...options.config, model });
    }
    const defaultBankPath = fileURLToPath(new URL('../data/unified_bank.json', cliUrl));
    const [bankData, detector, challenges] = await Promise.all([
      engine.readJson(options.bank ?? defaultBankPath),
      engine.readDetector(options.bank),
      engine.loadChallenges(options.challenges, options.count),
    ]);
    if (!Array.isArray(bankData?.models) || !bankData.models.length) {
      throw new Error('参考指纹库缺少有效的模型列表。');
    }
    if (detector.schema !== 'shared-detector-v2') {
      throw new Error('检测器文件格式不受支持。');
    }
    if (!engine.supportsSharedDetector(bankData, detector)) {
      throw new Error('参考指纹库与检测器文件不匹配。');
    }

    process.on('SIGINT', cancel);
    process.on('SIGTERM', terminate);
    display = createChineseDisplay(options, bankData.models.length, cancel, engine, token);
    const request = createRetryingRequest(options.retries, engine);

    if (options.models.length > 1) {
      const batchStartedAt = Date.now();
      const entries = [];
      for (let index = 0; index < options.models.length; index++) {
        if (abort.signal.aborted) break;
        const model = options.models[index];
        const modelOptions = { ...options, config: { ...options.config, model } };
        display.setBatch({ index: index + 1, total: options.models.length, model, startedAt: batchStartedAt, entries });
        const state = await engine.runDetection(
          modelOptions,
          bankData,
          detector,
          (next) => display.update(next),
          abort.signal,
          challenges,
          undefined,
          request
        );
        entries.push({ model, state });
        display.setBatch({ index: index + 1, total: options.models.length, model, startedAt: batchStartedAt, entries });
        display.update(state);
      }
      const cancelled = entries.some(({ state }) => state.cancelled) || abort.signal.aborted;
      const serialized = engine.serializeMultiResult(entries, options, bankData, undefined, batchStartedAt);
      if (options.output) {
        await writeFile(options.output, serialized, { mode: 0o600 });
      }
      await display.finish(options.output, undefined);
      display = undefined;
      if (cancelled) {
        process.exitCode = process.exitCode || 130;
      } else if (entries.some(({ state }) => state.rounds.some((round) => round.error))) {
        process.exitCode = 1;
      }
    } else {
      const state = await engine.runDetection(
        options,
        bankData,
        detector,
        (next) => display.update(next),
        abort.signal,
        challenges,
        undefined,
        request
      );
      display.update(state);
      const serialized = engine.serializeResult(state, options, bankData, undefined);
      if (options.output) {
        await writeFile(options.output, serialized, { mode: 0o600 });
      }
      await display.finish(options.output, undefined);
      display = undefined;
      if (state.cancelled || abort.signal.aborted) {
        process.exitCode = process.exitCode || 130;
      } else if (state.rounds.some((round) => round.error)) {
        process.exitCode = 1;
      }
    }
  } catch (error) {
    const rawMsg = engine.errorMessage(error, token || options.config.apiKey);
    const message = localizeSampleError(rawMsg);
    if (display) {
      await display.finish(undefined, message);
    } else {
      renderEarlyErrorPanel(message);
    }
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', terminate);
  }
}

async function main() {
  const authPath = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
  let auth;
  try {
    auth = JSON.parse(readFileSync(authPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('无法读取 Codex 登录文件。请检查 codex login status 和 CODEX_HOME。本工具只支持文件形式的 ChatGPT 登录。');
  }
  const token = auth.tokens?.access_token;
  if (auth.auth_mode !== 'chatgpt' || !token) {
    throw new Error('需要 Codex 的 ChatGPT 账号登录，请先运行 codex login。');
  }

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== endpoint || init?.method !== 'POST') {
      throw new Error('此适配器只允许请求 Codex 官方端点。');
    }
    const body = JSON.parse(init.body);
    if (!body.stream) throw new Error('Codex 账号调用需要流式 Responses 请求。');
    delete body.max_output_tokens;
    body.instructions ??= '';
    body.store = false;
    const headers = new Headers({
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`,
      originator: 'codex_cli_rs',
    });
    if (auth.tokens.account_id) headers.set('chatgpt-account-id', auth.tokens.account_id);
    try {
      const response = await originalFetch(endpoint, {
        ...init,
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
      });
      if (response.status === 401) {
        await response.body?.cancel();
        throw new Error('Codex 登录已失效，请通过 Codex 刷新登录后重试。');
      }
      const responseHeaders = new Headers(response.headers);
      if (response.ok && !responseHeaders.has('content-type')) {
        responseHeaders.set('content-type', 'text/event-stream');
      }
      return new Response(response.body, { status: response.status, headers: responseHeaders });
    } catch (error) {
      throw new Error(String(error.message).replaceAll(token, '[REDACTED]'));
    }
  };

  const cliUrl = new URL('./.runtime/node_modules/lmfpd/bin/fpd.js', import.meta.url);
  const rawArgs = process.argv.slice(2);
  const forwardedArgs = [
    '-b',
    endpoint,
    '-k',
    'local-codex-session',
    '-a',
    'responses',
    '--no-update-check',
    ...rawArgs,
  ];

  const isJsonOrHelp = rawArgs.some((arg) => arg === '--json' || arg === '-h' || arg === '--help');
  const forceNative =
    isJsonOrHelp ||
    rawArgs.some(
      (arg) =>
        arg === '--tokenizer' ||
        arg === '--image' ||
        arg === '--codex-cli' ||
        arg === '--codex-cli-path' ||
        arg.startsWith('--codex-cli-path=')
    );

  if (forceNative) {
    const showNote = !isJsonOrHelp && process.env.CODEX_FPD_FROM_PS === '1' && Boolean(process.stdout.isTTY);
    await runNativeLmfpd(cliUrl, forwardedArgs, showNote);
    return;
  }

  const engine = await loadLmfpdEngine(cliUrl);
  if (!engine) {
    const showNote = process.env.CODEX_FPD_FROM_PS === '1' && Boolean(process.stdout.isTTY);
    await runNativeLmfpd(cliUrl, forwardedArgs, showNote);
    return;
  }

  let options;
  try {
    options = engine.parseOptions(forwardedArgs);
  } catch (error) {
    const msg = engine.errorMessage(error, token);
    renderEarlyErrorPanel(msg);
    process.exitCode = 1;
    return;
  }

  if (!options || options.json || options.input || options.tokenizer || options.image || options.codexCli) {
    const showNote = Boolean(options) && !options.json && !options.input && process.env.CODEX_FPD_FROM_PS === '1' && Boolean(process.stdout.isTTY);
    await runNativeLmfpd(cliUrl, forwardedArgs, showNote);
    return;
  }

  await runChineseDetection(engine, cliUrl, options, token);
}

try {
  await main();
} catch (error) {
  const isJson = process.argv.slice(2).includes('--json');
  if (isJson) {
    console.error(error.message);
  } else {
    renderEarlyErrorPanel(error.message);
  }
  process.exitCode = 1;
}
