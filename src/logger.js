'use strict';

const fs = require('node:fs');
const path = require('node:path');

let debugEnabled = true;
let appVersion = '';

function timestamp(date = new Date()) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function fileTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

function prefix(level) {
  const name = appVersion ? `BilibiliAutoReply v${appVersion}` : 'BilibiliAutoReply';
  return `[${timestamp()}] [${level}] [${name}]`;
}

function info(...args) {
  console.log(prefix('INFO'), ...args);
}

function warn(...args) {
  console.warn(prefix('WARN'), ...args);
}

function error(...args) {
  console.error(prefix('ERROR'), ...args);
}

function debug(...args) {
  if (debugEnabled) console.debug(prefix('DEBUG'), ...args);
}

function configure(options = {}) {
  debugEnabled = options.debug !== false;
  appVersion = String(options.version || '');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeFilePart(value) {
  return String(value || 'unknown')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 80);
}

async function captureScreenshot(page, config) {
  if (!config.screenshotOnError || !page || page.isClosed()) return null;
  try {
    return await page.screenshot({ fullPage: false });
  } catch (screenshotError) {
    warn('捕获调试截图失败', screenshotError.message);
    return null;
  }
}

function saveScreenshotBuffer(buffer, config, prefixName) {
  if (!buffer || !config.screenshotOnError) return null;
  ensureDir(config.debugDir);
  const target = path.join(config.debugDir, `${safeFilePart(prefixName)}-${fileTimestamp()}.png`);
  fs.writeFileSync(target, buffer);
  warn(`调试截图已保存：${target}`);
  return target;
}

function observeComment(comment = {}, decision = {}, config = {}) {
  const record = {
    observedAt: new Date().toISOString(),
    source: String(comment.source || 'unknown'),
    decision: decision.shouldReply ? 'reply' : 'skip',
    reason: String(decision.reason || ''),
    ruleName: String(decision.match?.ruleName || ''),
    matchedKeyword: String(decision.match?.keyword || decision.excludedKeyword || ''),
    rpid: String(comment.rpid || ''),
    root: String(comment.root || ''),
    parent: String(comment.parent || ''),
    oid: String(comment.oid || ''),
    uname: String(comment.uname || ''),
    message: String(comment.message || ''),
    url: String(comment.url || comment.sourceUrl || '')
  };
  info('观察到评论', record);

  const options = config.commentObservation || {};
  if (options.enabled === false || !options.file) return record;
  try {
    const target = path.resolve(String(options.file));
    const maxBytes = Math.max(1024, Number(options.maxBytes) || 20 * 1024 * 1024);
    ensureDir(path.dirname(target));
    if (fs.existsSync(target) && fs.statSync(target).size >= maxBytes) {
      fs.copyFileSync(target, `${target}.previous`);
      fs.writeFileSync(target, '', 'utf8');
    }
    fs.appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
  } catch (observationError) {
    warn('写入评论观察记录失败，继续运行', observationError.message);
  }
  return record;
}

async function saveScreenshot(page, config, prefixName = 'reply-failed') {
  const buffer = await captureScreenshot(page, config);
  return saveScreenshotBuffer(buffer, config, prefixName);
}

module.exports = {
  configure,
  info,
  warn,
  error,
  debug,
  captureScreenshot,
  observeComment,
  saveScreenshotBuffer,
  saveScreenshot
};
