'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const logger = require('./logger');

const COMMENT_ID_ATTR = 'data-codex-bili-comment-id';
const ACTION_ATTR = 'data-codex-bili-action';
const EDITOR_ID_ATTR = 'data-codex-bili-editor-id';
const ACTIVE_EDITOR_ATTR = 'data-codex-bili-active-editor';
const API_COMMENT_TEXT_ATTR = 'data-codex-bili-api-comment-text';
const API_COMMENT_CONTAINER_ATTR = 'data-codex-bili-api-comment-container';
const TARGET_VIDEO_ATTR = 'data-codex-bili-target-video';

const pageCommentApiStates = new WeakMap();
const visitedBvids = new Set();
const finishedBvids = new Set();
const failedBvids = new Set();
const COMMENT_HISTORY_VERSION = 1;
const DEFAULT_COMMENT_HISTORY_FILE = path.resolve(__dirname, '..', 'comment-history.json');
let commentHistoryCache = null;
let commentHistoryCacheFile = '';
let praiseHistoryCache = null;
let praiseHistoryCacheFile = '';
let successfulReplyHistoryCache = null;
let successfulReplyHistoryCacheFile = '';
let primaryAutomationPage = null;
let consecutiveTargetSearchFailures = 0;

const EDITOR_SELECTOR = [
  'textarea',
  'input[type="text"]',
  'input:not([type])',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]'
].join(',');

const COMMENT_AREA_SELECTORS = [
  'bili-comments',
  '#commentapp',
  '#comment',
  '.reply-wrap',
  '.reply-warp',
  '.reply-list',
  '[class*="comment-container"]',
  '[class*="comment-list"]',
  '[class*="reply-list"]'
];

const COMMENT_ROOT_SELECTORS = [
  'bili-comment-renderer',
  '.reply-item',
  '.root-reply-container',
  '.sub-reply-container',
  '.sub-reply-item',
  '[class*="comment-item"]',
  '[class*="reply-item"]'
];

const COMMENT_CONTENT_SELECTOR = [
  'bili-rich-text',
  '.reply-content',
  '.root-reply .reply-content',
  '.sub-reply-item .reply-content',
  '[class*="reply-content"]',
  '[class*="comment-content"]',
  '[class*="message-content"]',
  '[part*="content"]',
  '#content'
].join(',');

class PauseAutomationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PauseAutomationError';
  }
}

class LoginRequiredError extends Error {
  constructor(message = '检测到 B 站需要重新登录') {
    super(message);
    this.name = 'LoginRequiredError';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function textHash(text) {
  return crypto.createHash('sha256').update(normalizeText(text)).digest('hex');
}

function findKeyword(text, keywords) {
  const normalized = normalizeText(text).toLowerCase();
  return keywords.find((keyword) => normalized.includes(normalizeText(keyword).toLowerCase())) || '';
}

function classifyReplyIntent(text, config) {
  const normalized = normalizeText(text).toLowerCase();
  // “我是不会……吗？我是没有……吗？”这类并列反问是在反驳前文，
  // 即使包含“不会安装”等需求词，也不能当成真实求助。
  const rhetoricalSelfQuestion = /我是(?:不|没|没有).{0,24}[吗么][？?]?\s*我是(?:不|没|没有).{0,24}[吗么]/i.test(normalized);
  if (rhetoricalSelfQuestion) {
    return {
      shouldReply: false,
      reason: '评论是在反问或吐槽，并非请求帮助',
      excludedKeyword: 'rhetorical-self-question',
      match: null
    };
  }
  const numberedTutorial = /(?:^|\s)1[.、]\s*.+(?:^|\s)2[.、]\s*.+(?:^|\s)3[.、]\s*/i.test(normalized);
  if (numberedTutorial) {
    return {
      shouldReply: false,
      reason: '评论是在分步骤分享教程，并非请求帮助',
      excludedKeyword: 'numbered-tutorial',
      match: null
    };
  }
  const excludedExactText = (config.replySafety?.excludeExactTexts || [])
    .find((value) => normalized === normalizeText(value).toLowerCase());
  const excludedStatementKeyword = findKeyword(
    text,
    config.replySafety?.excludeStatementKeywords || []
  );
  if (excludedExactText || excludedStatementKeyword) {
    return {
      shouldReply: false,
      reason: '评论是在陈述状态或普遍现象，并非明确求助',
      excludedKeyword: excludedExactText || excludedStatementKeyword,
      match: null
    };
  }

  const globalExcludedKeyword = findKeyword(text, config.replySafety?.excludeOfferKeywords || []);
  if (globalExcludedKeyword) {
    return {
      shouldReply: false,
      reason: '评论者正在提供帮助或服务',
      excludedKeyword: globalExcludedKeyword,
      match: null
    };
  }

  let missingIntent = null;
  for (const rule of config.replyRules || []) {
    if ((rule.excludeKeywords || []).length && findKeyword(text, rule.excludeKeywords)) continue;
    if ((rule.requireAnyKeywords || []).length && !findKeyword(text, rule.requireAnyKeywords)) continue;
    const keyword = findKeyword(text, rule.keywords || []);
    if (keyword && rule.replyText) {
      const requireDemandIntent = rule.requireDemandIntent ?? config.replySafety?.requireDemandIntent ?? false;
      const intentKeyword = findKeyword(text, rule.intentKeywords || config.replySafety?.demandIntentKeywords || []);
      if (requireDemandIntent && !intentKeyword) {
        missingIntent ||= { keyword, ruleName: rule.name || keyword };
        continue;
      }
      const match = {
        keyword,
        intentKeyword,
        replyText: String(rule.replyText),
        ruleName: rule.name || keyword
      };
      return { shouldReply: true, reason: '命中业务主题且表达明确需求', match };
    }
  }
  const keyword = findKeyword(text, config.autoReplyKeywords || []);
  if (keyword) {
    const intentKeyword = findKeyword(text, config.replySafety?.demandIntentKeywords || []);
    if (config.replySafety?.requireDemandIntent !== true || intentKeyword) {
      const match = { keyword, intentKeyword, replyText: config.replyText, ruleName: '默认回复' };
      return { shouldReply: true, reason: '命中默认规则且表达明确需求', match };
    }
    missingIntent ||= { keyword, ruleName: '默认回复' };
  }
  return {
    shouldReply: false,
    reason: missingIntent ? '命中主题但没有明确求助意图' : '未命中需要回复的业务主题',
    match: null
  };
}

function matchReplyRule(text, config) {
  return classifyReplyIntent(text, config).match;
}

function createCommentApiState() {
  return {
    apiCommentMap: new Map(),
    matchedCommentQueue: [],
    queuedCommentIds: new Set(),
    processedCommentIds: new Set(),
    failedCommentIds: new Set(),
    commentLocateAttempts: new Map(),
    commentLocateDeferrals: new Map(),
    apiListenerAttached: false,
    apiResponseSeen: false,
    apiResponseCount: 0,
    apiMatchedCount: 0,
    apiNextCursor: 0,
    apiFetchPage: 1,
    apiFetchRequests: 0,
    apiIsEnd: false,
    apiPrefetchRunning: false,
    apiPrefetchLimitReached: false,
    apiPrefetchToken: 0,
    replyInProgress: false,
    apiRoundsWithoutGrowth: 0,
    apiNoGrowthReported: false,
    currentBvid: '',
    currentOid: '',
    currentVideoScanStartedAt: 0,
    currentVideoNoNewCommentRounds: 0,
    currentVideoNoNewApiCommentRounds: 0,
    currentVideoNoNewMatchedRounds: 0,
    lastFinishApiCommentCount: -1,
    lastFinishDomVisibleCount: -1,
    lastFinishMatchedCount: -1,
    scanLoopRound: 0,
    lastScrollAtBottom: false,
    apiNoGrowthAfterLimitRounds: 0,
    pendingQueueAtBottomRounds: 0,
    lastBottomText: '',
    autoCommentedUrls: new Set(),
    repliedCount: 0,
    lastFailureReason: ''
  };
}

function commentApiKey(comment) {
  if (comment?.rpid) return String(comment.rpid);
  return `hash-${textHash(`${comment?.message || ''}\n${comment?.uname || ''}\n${comment?.ctime || ''}`)}`;
}

function getSuccessfulReplyHistoryConfig(config = {}) {
  const raw = config.successfulReplyHistory || {};
  return {
    enabled: raw.enabled !== false,
    file: path.resolve(String(raw.file || path.resolve(__dirname, '..', 'successful-reply-history.json'))),
    maxEntries: Math.max(100, Number(raw.maxEntries) || 20_000)
  };
}

function loadSuccessfulReplyHistory(config = {}) {
  const options = getSuccessfulReplyHistoryConfig(config);
  if (!options.enabled) return { version: 1, updatedAt: '', comments: {} };
  if (successfulReplyHistoryCache && successfulReplyHistoryCacheFile === options.file) {
    return successfulReplyHistoryCache;
  }
  let history = { version: 1, updatedAt: '', comments: {} };
  try {
    if (fs.existsSync(options.file)) {
      const raw = JSON.parse(fs.readFileSync(options.file, 'utf8'));
      if (raw?.comments && typeof raw.comments === 'object') {
        history = { ...history, ...raw, comments: { ...raw.comments } };
      }
    }
  } catch (error) {
    logger.warn('读取成功回复历史失败，本轮从空历史继续', { file: options.file, reason: error.message });
  }
  successfulReplyHistoryCache = history;
  successfulReplyHistoryCacheFile = options.file;
  return history;
}

function hasSuccessfullyRepliedComment(key, config = {}) {
  if (!key || getSuccessfulReplyHistoryConfig(config).enabled === false) return false;
  return Boolean(loadSuccessfulReplyHistory(config).comments?.[String(key)]);
}

function markSuccessfullyRepliedComment(key, config = {}, metadata = {}) {
  const options = getSuccessfulReplyHistoryConfig(config);
  if (!options.enabled || !key) return false;
  const history = loadSuccessfulReplyHistory(config);
  history.comments[String(key)] = {
    repliedAt: new Date().toISOString(),
    rpid: String(metadata.rpid || ''),
    oid: String(metadata.oid || ''),
    messageHash: metadata.message ? textHash(metadata.message) : '',
    ruleName: String(metadata.ruleName || '')
  };
  const entries = Object.entries(history.comments);
  if (entries.length > options.maxEntries) {
    entries.sort((a, b) => Date.parse(a[1]?.repliedAt || 0) - Date.parse(b[1]?.repliedAt || 0));
    for (const [oldKey] of entries.slice(0, entries.length - options.maxEntries)) delete history.comments[oldKey];
  }
  try {
    history.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(options.file), { recursive: true });
    fs.writeFileSync(options.file, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
    return true;
  } catch (error) {
    logger.warn('写入成功回复历史失败', { file: options.file, reason: error.message });
    return false;
  }
}

function flattenBilibiliReplies(replies, sourceUrl = '', seen = new Set()) {
  const output = [];
  let sourceOid = '';
  let sourceType = '';
  try {
    const parsed = new URL(sourceUrl);
    sourceOid = parsed.searchParams.get('oid') || '';
    sourceType = parsed.searchParams.get('type') || '';
  } catch {}

  const visit = (reply, inherited = {}) => {
    if (!reply || typeof reply !== 'object') return;
    const member = reply.member || reply.user || {};
    const content = reply.content || {};
    const comment = {
      rpid: String(reply.rpid || reply.rpid_str || ''),
      root: String(reply.root || inherited.root || ''),
      parent: String(reply.parent || inherited.parent || ''),
      oid: String(reply.oid || inherited.oid || sourceOid || ''),
      type: Number(reply.type || inherited.type || sourceType || 1),
      message: normalizeText(content.message || reply.message || ''),
      uname: normalizeText(member.uname || member.name || ''),
      mid: String(member.mid || reply.mid || ''),
      ctime: Number(reply.ctime || 0),
      like: Number(reply.like || 0),
      sourceUrl
    };
    const key = commentApiKey(comment);
    if (comment.message && !seen.has(key)) {
      seen.add(key);
      output.push(comment);
    }
    const childRoot = comment.root || comment.rpid || inherited.root || '';
    const children = [reply.replies, reply.children, reply.reply_control?.replies]
      .flatMap((value) => Array.isArray(value) ? value : value ? [value] : []);
    for (const child of children) {
      visit(child, { root: childRoot, parent: comment.rpid, oid: comment.oid, type: comment.type });
    }
  };

  const list = Array.isArray(replies) ? replies : replies ? [replies] : [];
  for (const reply of list) visit(reply);
  return output;
}

function parseBilibiliCommentApiResponse(json, url = '') {
  const data = json?.data || {};
  const seen = new Set();
  const sources = [
    data.replies,
    data.top_replies,
    data.upper?.top,
    data.root,
    data.top?.upper,
    data.top?.admin,
    data.top?.vote
  ];
  return sources.flatMap((source) => flattenBilibiliReplies(source, url, seen));
}

function cacheApiComments(state, comments, config) {
  let added = 0;
  let matched = 0;
  for (const comment of comments) {
    if (!comment?.message) continue;
    if (state.currentOid && comment.oid && String(comment.oid) !== String(state.currentOid)) continue;
    const key = commentApiKey(comment);
    if (state.apiCommentMap.has(key)) continue;
    state.apiCommentMap.set(key, { ...comment, key });
    added += 1;

    let decision = classifyReplyIntent(comment.message, config);
    if (decision.match && hasSuccessfullyRepliedComment(key, config)) {
      decision = {
        shouldReply: false,
        reason: '该评论此前已成功回复，跳过重复发送',
        match: null
      };
    }
    logger.observeComment({ ...comment, source: 'api', url: comment.sourceUrl }, decision, config);
    const ruleMatch = decision.match;
    if (!ruleMatch || state.processedCommentIds.has(key) || state.failedCommentIds.has(key) || state.queuedCommentIds.has(key)) continue;
    state.matchedCommentQueue.push({ ...comment, key, ...ruleMatch });
    state.queuedCommentIds.add(key);
    state.apiMatchedCount += 1;
    matched += 1;
    logger.info('接口发现命中评论', {
      keyword: ruleMatch.keyword,
      ruleName: ruleMatch.ruleName,
      message: comment.message,
      uname: comment.uname,
      rpid: comment.rpid
    });
  }
  return { added, matched };
}

function attachBilibiliCommentResponseListener(page, state = pageCommentApiStates.get(page), config = {}) {
  if (!state || state.apiListenerAttached) return state;
  state.apiListenerAttached = true;
  state.apiResponseHandler = async (response) => {
    const url = response.url();
    if (!/\/x\/v2\/reply(?:\/|\?)/i.test(url)) return;
    try {
      const responseOid = new URL(url).searchParams.get('oid') || '';
      if (!state.currentOid) {
        logger.debug('已捕获评论接口，等待当前视频 oid 后再缓存', url);
        return;
      }
      if (responseOid && String(responseOid) !== String(state.currentOid)) {
        logger.debug('忽略其他视频的延迟评论接口响应', { responseOid, currentOid: state.currentOid });
        return;
      }
      const json = await response.json();
      if (json?.code !== 0) {
        logger.debug('评论接口返回非成功状态', { url, code: json?.code, message: json?.message });
        return;
      }
      const comments = parseBilibiliCommentApiResponse(json, url);
      const result = cacheApiComments(state, comments, config);
      state.apiResponseSeen = true;
      state.apiResponseCount += 1;
      state.lastApiResponseAt = Date.now();
      const cursor = json?.data?.cursor;
      if (Number.isFinite(Number(cursor?.next))) state.apiNextCursor = Number(cursor.next);
      if (cursor?.is_end === true) state.apiIsEnd = true;
      logger.info('已监听到 B站评论接口', url);
      logger.info(`接口返回评论数量：${comments.length}`);
      if (result.added || result.matched) {
        logger.debug('评论接口缓存更新', result);
      }
    } catch (error) {
      logger.debug('忽略无法解析的评论接口', url, error.message);
    }
  };
  page.on('response', state.apiResponseHandler);
  return state;
}

function isVideoPage(url) {
  return /bilibili\.com\/(?:video\/|bangumi\/play\/)/i.test(String(url || ''));
}

function extractBvidFromUrl(url) {
  return String(url || '').match(/\/video\/(BV[0-9A-Za-z]+)/i)?.[1] || '';
}

function normalizeBvid(value) {
  const text = String(value || '').trim();
  const direct = text.match(/^BV[0-9A-Za-z]+$/i)?.[0] || '';
  return direct || extractBvidFromUrl(text);
}

function getCommentHistoryConfig(config = {}) {
  const raw = config.commentHistory || {};
  const skipWithinDays = Math.max(0, Number(raw.skipWithinDays ?? 5) || 0);
  const file = raw.file
    ? path.resolve(String(raw.file))
    : DEFAULT_COMMENT_HISTORY_FILE;
  return {
    enabled: raw.enabled !== false,
    skipWithinDays,
    file
  };
}

function createEmptyCommentHistory() {
  return {
    version: COMMENT_HISTORY_VERSION,
    updatedAt: '',
    videos: {}
  };
}

function normalizeCommentHistory(raw) {
  const history = createEmptyCommentHistory();
  if (!raw || typeof raw !== 'object') return history;
  history.version = Number(raw.version) || COMMENT_HISTORY_VERSION;
  history.updatedAt = String(raw.updatedAt || '');
  if (raw.videos && typeof raw.videos === 'object') {
    for (const [key, value] of Object.entries(raw.videos)) {
      const bvid = normalizeBvid(value?.bvid || key);
      if (!bvid || !value || typeof value !== 'object') continue;
      history.videos[bvid] = {
        ...value,
        bvid
      };
    }
  }
  return history;
}

function loadCommentHistory(config = {}) {
  const options = getCommentHistoryConfig(config);
  if (!options.enabled) return createEmptyCommentHistory();
  if (commentHistoryCache && commentHistoryCacheFile === options.file) return commentHistoryCache;

  let history = createEmptyCommentHistory();
  try {
    if (fs.existsSync(options.file)) {
      history = normalizeCommentHistory(JSON.parse(fs.readFileSync(options.file, 'utf8')));
    }
  } catch (error) {
    logger.warn('读取评论历史失败，本轮按空历史继续', {
      file: options.file,
      reason: error.message
    });
    history = createEmptyCommentHistory();
  }
  commentHistoryCache = history;
  commentHistoryCacheFile = options.file;
  return history;
}

function saveCommentHistory(config = {}, history = createEmptyCommentHistory()) {
  const options = getCommentHistoryConfig(config);
  if (!options.enabled) return false;
  try {
    history.version = COMMENT_HISTORY_VERSION;
    history.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(options.file), { recursive: true });
    fs.writeFileSync(options.file, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
    commentHistoryCache = history;
    commentHistoryCacheFile = options.file;
    return true;
  } catch (error) {
    logger.warn('写入评论历史失败，本轮继续运行但重启后可能无法跳过已评论视频', {
      file: options.file,
      reason: error.message
    });
    return false;
  }
}

function getRecentCommentRecord(bvidOrUrl, config = {}, now = Date.now()) {
  const options = getCommentHistoryConfig(config);
  if (!options.enabled || options.skipWithinDays <= 0) return null;
  const bvid = normalizeBvid(bvidOrUrl);
  if (!bvid) return null;
  const record = loadCommentHistory(config).videos[bvid];
  if (!record) return null;
  const timestamp = Date.parse(record.lastCommentedAt || record.commentedAt || record.updatedAt || '');
  if (!Number.isFinite(timestamp)) return null;
  const windowMs = options.skipWithinDays * 24 * 60 * 60 * 1000;
  const ageMs = now - timestamp;
  if (ageMs > windowMs) return null;
  return {
    ...record,
    bvid,
    ageDays: Math.max(0, ageMs) / (24 * 60 * 60 * 1000),
    expiresAt: new Date(timestamp + windowMs).toISOString()
  };
}

function isVideoCommentedRecently(bvidOrUrl, config = {}, now = Date.now()) {
  return Boolean(getRecentCommentRecord(bvidOrUrl, config, now));
}

function markVideoCommented(bvidOrUrl, config = {}, metadata = {}) {
  const options = getCommentHistoryConfig(config);
  if (!options.enabled) return '';
  const bvid = normalizeBvid(bvidOrUrl || metadata.url);
  if (!bvid) return '';
  const history = loadCommentHistory(config);
  const previous = history.videos[bvid] || {};
  const record = {
    ...previous,
    bvid,
    lastCommentedAt: new Date().toISOString(),
    title: normalizeText(metadata.title || previous.title || ''),
    url: String(metadata.url || previous.url || ''),
    reason: String(metadata.reason || previous.reason || 'comment'),
    commentTextHash: metadata.commentText
      ? textHash(metadata.commentText)
      : previous.commentTextHash || ''
  };
  history.videos[bvid] = record;
  saveCommentHistory(config, history);
  logger.info(`${options.skipWithinDays} 天内已评论视频将跳过`, {
    bvid,
    title: record.title,
    reason: record.reason,
    historyFile: options.file
  });
  return bvid;
}

function createEmptyPraiseHistory() {
  return { version: 1, updatedAt: '', videos: {} };
}

function loadPraiseHistory(config = {}) {
  const file = path.resolve(String(config.autoCommentAfterLike?.praise?.historyFile
    || path.resolve(__dirname, '..', 'praise-comment-history.json')));
  if (praiseHistoryCache && praiseHistoryCacheFile === file) return praiseHistoryCache;
  let history = createEmptyPraiseHistory();
  try {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw?.videos && typeof raw.videos === 'object') {
        history = { ...history, ...raw, videos: { ...raw.videos } };
      }
    }
  } catch (error) {
    logger.warn('读取赞美评论历史失败，本轮从空历史继续', { file, reason: error.message });
  }
  praiseHistoryCache = history;
  praiseHistoryCacheFile = file;
  return history;
}

function savePraiseHistory(config = {}, history = createEmptyPraiseHistory()) {
  const file = path.resolve(String(config.autoCommentAfterLike?.praise?.historyFile
    || path.resolve(__dirname, '..', 'praise-comment-history.json')));
  try {
    history.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
    praiseHistoryCache = history;
    praiseHistoryCacheFile = file;
    return true;
  } catch (error) {
    logger.warn('写入赞美评论历史失败', { file, reason: error.message });
    return false;
  }
}

function buildPraiseCandidates(config = {}) {
  const praise = config.autoCommentAfterLike?.praise || {};
  const candidates = [];
  for (const opener of praise.openers || []) {
    for (const detail of praise.details || []) {
      for (const closer of praise.closers || []) {
        candidates.push(`${normalizeText(opener)}，${normalizeText(detail)}。${normalizeText(closer)}`);
      }
    }
  }
  return [...new Set(candidates.filter((text) => text.length >= 12))];
}

function choosePraiseFromHistory(bvidOrUrl, config = {}, history = createEmptyPraiseHistory()) {
  const bvid = normalizeBvid(bvidOrUrl);
  if (!bvid) throw new Error('生成赞美评论时缺少视频 BV 号');
  if (history.videos[bvid]?.text) return history.videos[bvid].text;
  const candidates = buildPraiseCandidates(config);
  if (!candidates.length) throw new Error('赞美评论语料为空');
  const used = new Set(Object.values(history.videos || {}).map((record) => String(record?.text || '')));
  const start = Number.parseInt(textHash(bvid).slice(0, 8), 16) % candidates.length;
  let selected = '';
  for (let offset = 0; offset < candidates.length; offset += 1) {
    const candidate = candidates[(start + offset) % candidates.length];
    if (!used.has(candidate)) {
      selected = candidate;
      break;
    }
  }
  if (!selected) throw new Error(`赞美评论组合已全部使用（${candidates.length} 条）`);
  history.videos[bvid] = { text: selected, createdAt: new Date().toISOString() };
  return selected;
}

function getUniquePraiseComment(bvidOrUrl, config = {}) {
  const history = loadPraiseHistory(config);
  const text = choosePraiseFromHistory(bvidOrUrl, config, history);
  savePraiseHistory(config, history);
  return text;
}

function reservePraiseFromHistory(bvidOrUrl, config = {}, history = createEmptyPraiseHistory()) {
  const bvid = normalizeBvid(bvidOrUrl);
  if (!bvid) throw new Error('预留赞美评论时缺少视频 BV 号');
  const existing = history.videos?.[bvid]?.text;
  if (existing) return { text: String(existing), isNew: false, bvid };
  return { text: choosePraiseFromHistory(bvid, config, history), isNew: true, bvid };
}

function reserveUniquePraiseComment(bvidOrUrl, config = {}) {
  const history = loadPraiseHistory(config);
  const reservation = reservePraiseFromHistory(bvidOrUrl, config, history);
  if (reservation.isNew) savePraiseHistory(config, history);
  return reservation;
}

function releaseUniquePraiseReservation(bvidOrUrl, text, config = {}) {
  const bvid = normalizeBvid(bvidOrUrl);
  if (!bvid) return false;
  const history = loadPraiseHistory(config);
  const record = history.videos?.[bvid];
  if (!record || record.publishedAt || String(record.text || '') !== String(text || '')) return false;
  delete history.videos[bvid];
  savePraiseHistory(config, history);
  return true;
}

function markPraiseCommentPublished(bvidOrUrl, text, config = {}) {
  const bvid = normalizeBvid(bvidOrUrl);
  if (!bvid) return false;
  const history = loadPraiseHistory(config);
  const record = history.videos?.[bvid];
  if (!record || String(record.text || '') !== String(text || '')) return false;
  record.publishedAt = new Date().toISOString();
  savePraiseHistory(config, history);
  return true;
}

async function markCurrentVideoCommented(page, config = {}, state = null, metadata = {}) {
  const bvid = state?.currentBvid
    || extractBvidFromUrl(page.url())
    || await getCurrentBvid(page).catch(() => '');
  const title = metadata.title || await getCurrentVideoTitle(page).catch(() => '');
  return markVideoCommented(bvid || page.url(), config, {
    ...metadata,
    title,
    url: metadata.url || page.url()
  });
}

function markVideoVisited(url) {
  const bvid = extractBvidFromUrl(url);
  if (bvid) visitedBvids.add(bvid);
  return bvid;
}

function markVideoFinished(url) {
  const bvid = extractBvidFromUrl(url);
  if (bvid) {
    visitedBvids.add(bvid);
    finishedBvids.add(bvid);
  }
  return bvid;
}

function isVideoVisited(url) {
  const bvid = extractBvidFromUrl(url);
  return Boolean(bvid && visitedBvids.has(bvid));
}

function isVideoFinished(url) {
  const bvid = extractBvidFromUrl(url);
  return Boolean(bvid && finishedBvids.has(bvid));
}

function getPageType(url) {
  const value = String(url || '');
  if (isVideoPage(value)) return '视频页';
  if (/search\.bilibili\.com/i.test(value)) return '搜索页';
  if (/www\.bilibili\.com\/?(?:[?#].*)?$/i.test(value)) return '首页';
  return '其他';
}

function setAutomationState(state, nextState) {
  if (state.machineState === nextState) return;
  state.machineState = nextState;
  logger.info(`自动化状态：${nextState}`);
}

async function getViewportSize(page) {
  return page.viewportSize() || page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
}

async function clickByCenter(page, elementHandle, name = 'element') {
  await elementHandle.scrollIntoViewIfNeeded?.().catch(() => {});
  let box = await elementHandle.boundingBox();
  if (!box) throw new Error(`无法获取 ${name} 的坐标`);
  let x = box.x + box.width / 2;
  let y = box.y + box.height / 2;

  const pointStillTargetsElement = () => elementHandle.evaluate((target, point) => {
    const composedContains = (ancestor, node) => {
      let current = node;
      while (current) {
        if (current === ancestor) return true;
        if (current.parentElement) current = current.parentElement;
        else {
          const root = current.getRootNode?.();
          current = root?.host instanceof Element ? root.host : null;
        }
      }
      return false;
    };
    let top = document.elementFromPoint(point.x, point.y);
    while (top?.shadowRoot?.elementFromPoint) {
      const inner = top.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === top) break;
      top = inner;
    }
    return Boolean(top && (composedContains(target, top) || composedContains(top, target)));
  }, { x, y }).catch(() => false);

  // 一步直达目标，避免多段鼠标轨迹经过顶部导航并触发漫画/会员购浮层。
  await page.mouse.move(x, y, { steps: 1 });
  await sleep(400);
  let safeToClick = await pointStillTargetsElement();
  if (!safeToClick) {
    logger.warn(`${name} 的点击位置被浮层遮挡，正在关闭浮层后重试`);
    await page.keyboard.press('Escape').catch(() => {});
    const viewport = await getViewportSize(page).catch(() => null);
    if (viewport) await page.mouse.move(Math.max(10, viewport.width - 30), Math.max(10, viewport.height - 30), { steps: 1 });
    await sleep(500);
    await elementHandle.scrollIntoViewIfNeeded?.().catch(() => {});
    box = await elementHandle.boundingBox();
    if (!box) throw new Error(`关闭浮层后无法获取 ${name} 的坐标`);
    x = box.x + box.width / 2;
    y = box.y + box.height / 2;
    await page.mouse.move(x, y, { steps: 1 });
    await sleep(500);
    safeToClick = await pointStillTargetsElement();
  }
  if (!safeToClick) {
    throw new Error(`${name} 被页面浮层遮挡，已取消本次点击以避免误操作`);
  }
  await page.mouse.down();
  await page.mouse.up();
}

async function findTargetVideoCardOnCurrentPage(page, config) {
  const selectors = [
    'a[href*="/video/BV"]',
    '.bili-video-card a[href*="/video/BV"]',
    '.video-card a[href*="/video/BV"]',
    '[class*="video-card"] a[href*="/video/BV"]',
    '[class*="bili-video-card"] a[href*="/video/BV"]'
  ];
  const links = page.locator([...new Set(selectors)].join(','));
  const count = Math.min(await links.count().catch(() => 0), 1000);
  const candidateMap = new Map();

  for (let index = 0; index < count; index += 1) {
    const link = links.nth(index);
    const info = await link.evaluate((anchor) => {
      const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const href = new URL(anchor.getAttribute('href') || anchor.href || '', location.href).href;
      let scope = anchor;
      let titleElement = anchor.querySelector('h3,[class*="title"]');
      let image = anchor.querySelector('img');
      for (let depth = 0; depth < 8 && scope; depth += 1, scope = scope.parentElement) {
        titleElement ||= scope.querySelector?.('h3,[class*="title"]');
        image ||= scope.querySelector?.('img');
        if (titleElement) break;
      }
      const title = [
        anchor.getAttribute('title'),
        anchor.getAttribute('aria-label'),
        titleElement?.getAttribute('title'),
        titleElement?.getAttribute('aria-label'),
        titleElement?.innerText,
        anchor.innerText,
        image?.getAttribute('alt')
      ].map(normalize).find((value) => value.length >= 2 && value.length <= 300) || '';
      const rect = anchor.getBoundingClientRect();
      const style = getComputedStyle(anchor);
      return {
        href,
        title,
        rendered: rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
      };
    }).catch(() => null);
    if (!info?.rendered) continue;
    const bvid = extractBvidFromUrl(info.href);
    if (!bvid) continue;
    const keyword = findKeyword(info.title, config.videoKeywords || []);
    const entry = { link, ...info, bvid, keyword };
    const previous = candidateMap.get(bvid);
    const quality = (keyword ? 10_000 : 0) + Math.min(info.title.length, 500)
      - (/^(?:\d+[.万亿]?\s*)+$/.test(info.title) ? 1000 : 0);
    if (!previous || quality > previous.quality) candidateMap.set(bvid, { ...entry, quality });
  }

  const candidates = [...candidateMap.values()];
  const targets = candidates.filter((candidate) => candidate.keyword);
  const recentSkipped = targets.filter((candidate) => isVideoCommentedRecently(candidate.bvid, config));
  const available = targets.find((candidate) => !visitedBvids.has(candidate.bvid)
    && !finishedBvids.has(candidate.bvid)
    && !failedBvids.has(candidate.bvid)
    && !isVideoCommentedRecently(candidate.bvid, config));
  logger.info(`当前页面找到的视频卡片数量：${candidates.length}`);
  logger.info(`当前页面找到的 Codex 视频数量：${targets.length}`);
  if (recentSkipped.length) {
    logger.info(`${getCommentHistoryConfig(config).skipWithinDays} 天内已评论视频跳过数量：${recentSkipped.length}`);
  }
  if (!available) return { candidate: null, videoCount: candidates.length, targetCount: targets.length };

  const token = `target-video-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await available.link.evaluate((element, { attr, value }) => {
    element.setAttribute(attr, value);
    // 保持真实点击，但让 B 站卡片在当前受控标签页内导航。
    element.removeAttribute('target');
  }, { attr: TARGET_VIDEO_ATTR, value: token });
  return {
    candidate: {
      title: available.title,
      url: available.href,
      bvid: available.bvid,
      keyword: available.keyword,
      locator: page.locator(`[${TARGET_VIDEO_ATTR}="${token}"]`)
    },
    videoCount: candidates.length,
    targetCount: targets.length
  };
}

async function openVideoCandidate(page, candidate, config) {
  if (!candidate?.bvid || visitedBvids.has(candidate.bvid) || finishedBvids.has(candidate.bvid) || failedBvids.has(candidate.bvid)) {
    return false;
  }
  const recentRecord = getRecentCommentRecord(candidate.bvid, config);
  if (recentRecord) {
    logger.info(`${getCommentHistoryConfig(config).skipWithinDays} 天内已评论过，跳过打开视频`, {
      bvid: candidate.bvid,
      title: candidate.title,
      lastCommentedAt: recentRecord.lastCommentedAt,
      expiresAt: recentRecord.expiresAt
    });
    return false;
  }
  if (visitedBvids.size >= (config.autoSwitchVideo?.maxVideosPerRun || 100)) {
    logger.warn('已达到本次运行最大视频数量，不再打开新视频');
    return false;
  }
  logger.info(`准备打开的视频标题：${candidate.title}`);
  logger.info(`准备打开的视频 URL：${candidate.url}`);
  visitedBvids.add(candidate.bvid);

  try {
    let opened = false;
    if (config.autoOpenVideo?.openByRealClick !== false && candidate.locator) {
      const pagesBeforeClick = new Set(page.context().pages());
      await candidate.locator.scrollIntoViewIfNeeded().catch(() => {});
      const navigation = page.waitForURL(/\/video\/BV/i, { timeout: 8000 }).then(() => true).catch(() => false);
      await clickByCenter(page, candidate.locator, '目标视频卡片');
      opened = await navigation;
      if (!opened) {
        for (const popup of page.context().pages()) {
          if (popup !== page && !pagesBeforeClick.has(popup)) await popup.close().catch(() => {});
        }
      }
    }
    if (!opened || extractBvidFromUrl(page.url()) !== candidate.bvid) {
      await page.goto(candidate.url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    }
    await page.waitForURL(/\/video\/BV/i, { timeout: 15_000 });
    await sleep(2000);
    if (extractBvidFromUrl(page.url()) !== candidate.bvid) throw new Error('打开后 BV 号与目标不一致');
    consecutiveTargetSearchFailures = 0;
    logger.info(`已打开目标视频：${candidate.bvid}`);
    logger.info(`已访问视频数量：${visitedBvids.size}`);
    logger.info(`已完成视频数量：${finishedBvids.size}`);
    return true;
  } catch (error) {
    failedBvids.add(candidate.bvid);
    logger.warn('打开目标视频失败，继续寻找下一个', {
      bvid: candidate.bvid,
      title: candidate.title,
      reason: error.message
    });
    return false;
  }
}

async function openTargetVideoFromCurrentPage(page, config) {
  const found = await findTargetVideoCardOnCurrentPage(page, config);
  if (!found.candidate) return false;
  return openVideoCandidate(page, found.candidate, config);
}

async function openTargetVideoFromSearch(page, config) {
  if (config.autoOpenVideo?.searchWhenNotFound === false) return false;
  const keywords = config.search?.keywords || ['Codex'];
  const maxPages = Math.max(1, config.search?.maxPages || 1);
  const template = config.search?.urlTemplate || 'https://search.bilibili.com/all?keyword={keyword}';
  for (const keyword of keywords) {
    for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
      const baseUrl = template.replace('{keyword}', encodeURIComponent(keyword));
      const searchUrl = `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}page=${pageNumber}`;
      logger.info('当前页面未找到目标视频，进入搜索页', { keyword, page: pageNumber });
      await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      await sleep(2000);
      if (await openTargetVideoFromCurrentPage(page, config)) return true;
    }
  }
  consecutiveTargetSearchFailures += 1;
  const retryMs = consecutiveTargetSearchFailures >= 10 ? 30_000 : (config.autoOpenVideo?.retryIntervalMs || 10_000);
  logger.warn(`未找到可打开的 Codex 视频，等待 ${Math.ceil(retryMs / 1000)} 秒后重试`, {
    failures: consecutiveTargetSearchFailures
  });
  await sleep(retryMs);
  return false;
}

async function findNextTargetVideoCandidate(page, config) {
  return findTargetVideoCardOnCurrentPage(page, config);
}

async function openNextTargetVideo(page, config) {
  if (config.autoSwitchVideo?.enabled === false) return false;
  if (config.autoSwitchVideo?.preferRelatedVideos !== false) {
    const related = await findNextTargetVideoCandidate(page, config);
    if (related.candidate && await openVideoCandidate(page, related.candidate, config)) return true;
  }
  if (config.autoSwitchVideo?.preferSearchResults !== false && await openTargetVideoFromSearch(page, config)) return true;

  await page.goto(config.startUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
  await sleep(2000);
  if (await openTargetVideoFromCurrentPage(page, config)) return true;
  return openTargetVideoFromSearch(page, config);
}

async function getCurrentVideoTitle(page) {
  const selectors = ['h1', '.video-title', '[class*="video-title"]', '[class*="title"]'];
  for (const selector of selectors) {
    const candidates = page.locator(selector);
    const count = Math.min(await candidates.count().catch(() => 0), 80);
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth(index);
      const usable = await candidate.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return null;
        if (element.closest('header,nav,[role="search"],[class*="search" i],[class*="comment" i],[class*="reply" i]')) return null;
        const text = String(element.getAttribute('title') || element.innerText || element.textContent || '')
          .replace(/\s+/g, ' ').trim();
        if (text.length < 2 || text.length > 300) return null;
        return { text, top: rect.top, area: rect.width * rect.height };
      }).catch(() => null);
      if (usable) return usable.text;
    }
  }

  return page.evaluate(() => String(document.title || '')
    .replace(/_哔哩哔哩_bilibili\s*$/i, '')
    .replace(/-\s*bilibili\s*$/i, '')
    .replace(/哔哩哔哩\s*$/i, '')
    .replace(/[\s_-]+$/g, '')
    .trim());
}

async function isTargetVideo(page, config) {
  const title = await getCurrentVideoTitle(page);
  const keyword = isVideoPage(page.url()) ? findKeyword(title, config.videoKeywords) : '';
  return { title, keyword, isTarget: Boolean(keyword), isVideoPage: isVideoPage(page.url()) };
}

async function getCurrentBvid(page) {
  const urlMatch = String(page.url()).match(/\/video\/(BV[0-9A-Za-z]+)/i);
  if (urlMatch) return urlMatch[1];
  return page.evaluate(() => {
    const state = window.__INITIAL_STATE__ || {};
    return String(state.bvid || state.videoData?.bvid || state.epInfo?.bvid || '');
  }).catch(() => '');
}

async function getCurrentOidFromPageOrApi(page, state = pageCommentApiStates.get(page), bvid = '') {
  if (state?.currentOid) return String(state.currentOid);
  const pageOid = await page.evaluate(() => {
    const initial = window.__INITIAL_STATE__ || {};
    const playInfo = window.__playinfo__ || {};
    const candidates = [
      initial.aid,
      initial.videoData?.aid,
      initial.epInfo?.aid,
      initial.epInfo?.archive?.aid,
      playInfo.data?.aid
    ];
    return String(candidates.find((value) => value != null && value !== '') || '');
  }).catch(() => '');
  if (pageOid) {
    if (state) state.currentOid = pageOid;
    return pageOid;
  }

  const currentBvid = bvid || await getCurrentBvid(page);
  if (!currentBvid) return '';
  const apiOid = await page.evaluate(async (videoBvid) => {
    const response = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(videoBvid)}`, {
      credentials: 'include'
    });
    const json = await response.json();
    return json?.code === 0 ? String(json.data?.aid || '') : '';
  }, currentBvid).catch((error) => {
    logger.debug('从视频信息接口获取 oid 失败', error.message);
    return '';
  });
  if (apiOid && state) state.currentOid = apiOid;
  return apiOid;
}

async function fetchCommentsByApi(page, oid, pageNumber = 1, state = pageCommentApiStates.get(page), config = {}) {
  if (!oid || !state || state.apiIsEnd) return { comments: [], added: 0, matched: 0, exhausted: state?.apiIsEnd === true };
  state.apiFetchRequests += 1;
  const cursor = Number.isFinite(Number(state.apiNextCursor)) ? Number(state.apiNextCursor) : 0;
  const result = await page.evaluate(async ({ videoOid, next, pn, pageSize, requestTimeoutMs }) => {
    const requests = [
      `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${encodeURIComponent(videoOid)}&next=${next}&mode=3&plat=1`,
      `https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(videoOid)}&pn=${pn}&ps=${pageSize}&sort=2`
    ];
    let last = null;
    for (const url of requests) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timeout = controller
        ? setTimeout(() => controller.abort(), Math.max(1000, requestTimeoutMs || 8000))
        : null;
      try {
        const response = await fetch(url, {
          credentials: 'include',
          signal: controller?.signal
        });
        const json = await response.json();
        last = { url, json };
        if (json?.code === 0 && (json?.data?.replies?.length || json?.data?.top_replies?.length)) return last;
      } catch (error) {
        last = { url, error: error.name === 'AbortError' ? '请求超时' : error.message };
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    return last;
  }, {
    videoOid: String(oid),
    next: cursor,
    pn: pageNumber,
    pageSize: config.apiPageSize || 20,
    requestTimeoutMs: config.apiRequestTimeoutMs || 8000
  }).catch((error) => ({ error: error.message }));

  if (!state.currentOid || String(state.currentOid) !== String(oid)) {
    logger.debug('忽略已切换视频的主动评论接口结果', {
      responseOid: String(oid),
      currentOid: String(state.currentOid || '')
    });
    return { comments: [], added: 0, matched: 0, exhausted: false, stale: true };
  }

  if (!result?.json || result.json.code !== 0) {
    const reason = result?.json?.message || result?.error || '未知错误';
    logger.warn('主动读取评论接口失败', { oid: String(oid), reason });
    state.lastFailureReason = `主动读取评论接口失败：${reason}`;
    return { comments: [], added: 0, matched: 0, exhausted: false };
  }

  const comments = parseBilibiliCommentApiResponse(result.json, result.url);
  const cached = cacheApiComments(state, comments, config);
  const responseCursor = result.json?.data?.cursor;
  if (Number.isFinite(Number(responseCursor?.next))) state.apiNextCursor = Number(responseCursor.next);
  else state.apiFetchPage = pageNumber + 1;
  if (responseCursor?.is_end === true || comments.length === 0) state.apiIsEnd = true;
  state.apiResponseSeen = true;
  logger.info(`接口返回评论数量：${comments.length}`);
  return { comments, ...cached, exhausted: state.apiIsEnd };
}

function startCommentApiPrefetch(page, state, config) {
  if (!state?.currentOid || state.apiIsEnd || state.apiPrefetchRunning || page.isClosed()) return false;
  const oid = String(state.currentOid);
  const token = state.apiPrefetchToken + 1;
  const maxRequests = Math.max(1, config.maxApiPages || 10);
  const intervalMs = Math.max(80, config.apiPrefetchIntervalMs || 180);
  if (state.apiFetchRequests >= maxRequests) {
    if (!state.apiPrefetchLimitReached) {
      state.apiPrefetchLimitReached = true;
      logger.warn('后台评论接口预取已达到上限，后续依靠页面滚动和稳定轮数结束当前视频', {
        oid,
        requests: state.apiFetchRequests,
        cached: state.apiCommentMap.size,
        maxRequests
      });
    }
    return false;
  }
  state.apiPrefetchToken = token;
  state.apiPrefetchRunning = true;
  logger.debug('启动后台评论接口预取', { oid, maxRequests });

  void (async () => {
    while (!page.isClosed()
      && state.apiPrefetchToken === token
      && String(state.currentOid) === oid
      && !state.apiIsEnd
      && state.apiFetchRequests < maxRequests) {
      const before = state.apiCommentMap.size;
      await fetchCommentsByApi(page, oid, state.apiFetchPage, state, config);
      if (state.apiPrefetchToken !== token || String(state.currentOid) !== oid) break;
      if (state.apiCommentMap.size === before && state.apiIsEnd) break;
      await sleep(intervalMs);
    }
  })().catch((error) => {
    logger.warn('后台评论接口预取失败，继续使用页面滚动加载', error.message);
  }).finally(() => {
    if (state.apiPrefetchToken === token) {
      state.apiPrefetchRunning = false;
      if (!state.apiIsEnd && state.apiFetchRequests >= maxRequests) state.apiPrefetchLimitReached = true;
      logger.debug('后台评论接口预取结束', {
        oid,
        requests: state.apiFetchRequests,
        cached: state.apiCommentMap.size,
        isEnd: state.apiIsEnd
      });
    }
  });
  return true;
}

async function triggerCommentApiLoading(page, state, config) {
  const before = state.apiCommentMap.size;
  const scrollResult = await scrollCommentContainer(page, config);
  const extraWait = Math.max(0, (config.apiLoadWaitMs || 800) - config.scrollIntervalMs);
  if (extraWait) await sleep(extraWait);
  const after = state.apiCommentMap.size;
  if (after > before) {
    state.apiRoundsWithoutGrowth = 0;
    state.apiNoGrowthAfterLimitRounds = 0;
    state.apiNoGrowthReported = false;
  } else {
    state.apiRoundsWithoutGrowth += 1;
    if (state.apiPrefetchLimitReached) state.apiNoGrowthAfterLimitRounds += 1;
  }
  if (state.apiRoundsWithoutGrowth >= (config.maxApiRoundsWithoutGrowth || 10) && !state.apiNoGrowthReported) {
    state.apiNoGrowthReported = true;
    logger.warn('连续多轮没有新的评论接口数据', {
      rounds: state.apiRoundsWithoutGrowth,
      cached: state.apiCommentMap.size,
      apiResponseSeen: state.apiResponseSeen
    });
    await logger.saveScreenshot(page, config, 'comment-api-no-growth');
  }
  return { ...scrollResult, apiGrew: after > before };
}

async function detectCommentBottomText(page, config) {
  const bottomKeywords = config.finishDetect?.bottomTextKeywords || [];
  for (const keyword of bottomKeywords) {
    const matches = page.getByText(keyword, { exact: false });
    const count = Math.min(await matches.count().catch(() => 0), 12);
    for (let index = 0; index < count; index += 1) {
      const visible = await matches.nth(index).evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
        const excluded = Boolean(element.closest('header,nav,aside,[role="search"],[class*="recommend" i],[class*="search" i],[class*="video-card" i]'));
        return !excluded
          && rect.width > 10
          && rect.height > 5
          && rect.bottom > 0
          && rect.top < innerHeight + 240
          && style.display !== 'none'
          && style.visibility !== 'hidden'
          && text.length <= 120;
      }).catch(() => false);
      if (visible) return keyword;
    }
  }
  return '';
}

function skipUnrenderedQueueAtBottomIfNeeded(state, config, metrics = {}) {
  const finishConfig = config.finishDetect || {};
  if (finishConfig.skipUnrenderedQueueAtBottom === false) return 0;
  const bottomDetected = Boolean(metrics.bottomText) || metrics.atBottom === true || state.apiIsEnd === true;
  const apiLimitStalled = state.apiPrefetchLimitReached
    && state.apiNoGrowthAfterLimitRounds >= Math.max(1, Number(finishConfig.noNewApiCommentRoundsLimit) || 8);
  if ((!bottomDetected && !apiLimitStalled) || state.replyInProgress || !state.matchedCommentQueue.length) {
    state.pendingQueueAtBottomRounds = 0;
    return 0;
  }

  state.pendingQueueAtBottomRounds += 1;
  const requiredRounds = Math.max(1, Number(finishConfig.maxPendingQueueAtBottomRounds) || 3);
  if (state.pendingQueueAtBottomRounds < requiredRounds) return 0;

  const maxLocateAttempts = Math.max(1, Number(config.commentLocateAttempts) || 8);
  const perRoundAttempts = Math.max(1, Number(config.commentLocateAttemptsPerQueueRound) || 2);
  const minAttempts = Math.max(
    perRoundAttempts,
    Number(finishConfig.minLocateAttemptsBeforeSkipAtBottom) || (maxLocateAttempts - perRoundAttempts)
  );
  const maxDeferrals = Math.max(0, Number(config.commentLocateMaxDeferrals) || 0);
  const kept = [];
  let skipped = 0;

  for (const comment of state.matchedCommentQueue) {
    const key = comment.key || commentApiKey(comment);
    const attempts = state.commentLocateAttempts.get(key) || 0;
    const deferrals = state.commentLocateDeferrals.get(key) || 0;
    if (attempts >= minAttempts || deferrals >= maxDeferrals) {
      state.queuedCommentIds.delete(key);
      state.failedCommentIds.add(key);
      state.commentLocateAttempts.delete(key);
      state.commentLocateDeferrals.delete(key);
      skipped += 1;
      logger.warn('评论扫描已收敛，接口命中评论仍无法在页面定位，跳过以便切换视频', {
        rpid: comment.rpid,
        attempts,
        deferrals,
        apiLimitStalled,
        bottomText: metrics.bottomText || '',
        message: comment.message
      });
    } else {
      kept.push(comment);
    }
  }

  if (skipped) {
    state.matchedCommentQueue.length = 0;
    state.matchedCommentQueue.push(...kept);
    state.lastFailureReason = `扫描收敛后跳过 ${skipped} 条无法定位的接口命中评论`;
  }
  if (!state.matchedCommentQueue.length) state.pendingQueueAtBottomRounds = 0;
  return skipped;
}

async function isCurrentVideoCommentScanFinished(page, state, config, metrics = {}) {
  const finishConfig = config.finishDetect || {};
  if (finishConfig.enabled === false) return { finished: false, reason: 'disabled' };
  const apiCount = state.apiCommentMap.size;
  const hasDomVisibleCount = Number.isFinite(Number(metrics.domVisibleCount));
  const domVisibleCount = hasDomVisibleCount ? Number(metrics.domVisibleCount) : state.lastFinishDomVisibleCount;
  const matchedCount = state.apiMatchedCount;

  state.currentVideoNoNewApiCommentRounds = apiCount > state.lastFinishApiCommentCount
    ? 0 : state.currentVideoNoNewApiCommentRounds + 1;
  if (hasDomVisibleCount) {
    state.currentVideoNoNewCommentRounds = domVisibleCount !== state.lastFinishDomVisibleCount
      ? 0 : state.currentVideoNoNewCommentRounds + 1;
    state.lastFinishDomVisibleCount = domVisibleCount;
  }
  state.currentVideoNoNewMatchedRounds = matchedCount > state.lastFinishMatchedCount
    ? 0 : state.currentVideoNoNewMatchedRounds + 1;
  state.lastFinishApiCommentCount = apiCount;
  state.lastFinishMatchedCount = matchedCount;

  const elapsedMs = Date.now() - state.currentVideoScanStartedAt;
  const minScanMs = config.minScanDurationBeforeFinishMs || 15_000;
  const bottomText = metrics.bottomText || await detectCommentBottomText(page, config);

  const apiLimit = finishConfig.noNewApiCommentRoundsLimit || 8;
  const commentLimit = finishConfig.noNewCommentRoundsLimit || 8;
  const apiStable = state.currentVideoNoNewApiCommentRounds >= apiLimit;
  const domStable = hasDomVisibleCount && state.currentVideoNoNewCommentRounds >= commentLimit;
  const matchedStable = state.currentVideoNoNewMatchedRounds >= commentLimit;
  const queuesClear = state.matchedCommentQueue.length === 0 && state.replyInProgress === false;
  const noComments = apiCount === 0 && apiStable && domStable;
  const bottomDetected = Boolean(bottomText) || metrics.atBottom === true || state.apiIsEnd === true;
  const stableAtBottom = bottomDetected && (apiStable || domStable || Boolean(bottomText));
  const apiLimitStalled = state.apiPrefetchLimitReached
    && state.apiNoGrowthAfterLimitRounds >= apiLimit;
  const finished = elapsedMs >= minScanMs && queuesClear
    && (Boolean(bottomText) || stableAtBottom || apiLimitStalled || (apiStable && matchedStable) || noComments);

  logger.info(`当前视频页面可见评论稳定轮数：${hasDomVisibleCount ? state.currentVideoNoNewCommentRounds : '未采样（API后台模式）'}`);
  logger.info(`当前视频无新增接口评论轮数：${state.currentVideoNoNewApiCommentRounds}`);
  if (state.apiPrefetchLimitReached) logger.info(`接口预取达到上限后的无新增轮数：${state.apiNoGrowthAfterLimitRounds}`);
  logger.info(`当前视频评论是否已扫到底：${bottomDetected ? '是' : '否'}`);
  if (bottomDetected && !queuesClear) {
    logger.info(`页面已到底，但仍有待定位/待回复队列：${state.matchedCommentQueue.length}`);
  }
  return {
    finished,
    elapsedMs,
    bottomText,
    atBottom: bottomDetected,
    noComments,
    reason: bottomText || (noComments ? 'no-comments' : stableAtBottom ? 'stable-bottom' : apiLimitStalled ? 'api-prefetch-limit-stable' : apiStable ? 'api-stable' : '')
  };
}

async function finishCurrentVideoAndSwitchNext(page, state, config, finishResult = {}) {
  if (state.matchedCommentQueue.length || state.replyInProgress) return false;
  const bvid = markVideoFinished(page.url());
  logger.info('当前视频评论已扫描完成，准备切换下一个 Codex 视频', {
    bvid,
    reason: finishResult.reason || 'finished'
  });
  logger.info(`已访问视频数量：${visitedBvids.size}`);
  logger.info(`已完成视频数量：${finishedBvids.size}`);
  logger.info('准备切换下一个视频');
  await sleep(config.finishDetect?.switchAfterFinishDelayMs
    || config.autoSwitchVideo?.delayAfterFinishMs || 2000);
  return openNextTargetVideo(page, config);
}

async function findVideoLikeButton(page) {
  const token = `video-like-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const found = await page.evaluate(({ actionAttr, actionToken }) => {
    const selectors = [
      '#arc_toolbar_report .video-like',
      '.video-toolbar-left .video-like',
      '.video-toolbar-v1 .video-like',
      '.video-like.video-toolbar-left-item',
      '.video-like',
      '[aria-label="点赞"]',
      '[title="点赞"]'
    ];
    const candidates = [...new Set(selectors.flatMap((selector) => [...document.querySelectorAll(selector)]))];
    let best = null;
    let bestScore = -Infinity;

    for (const element of candidates) {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width < 16 || rect.height < 16 || style.display === 'none' || style.visibility === 'hidden') continue;
      if (element.closest('bili-comments,#commentapp,#comment,[class*="comment" i],[class*="reply" i]')) continue;

      const className = String(element.className?.baseVal || element.className || '');
      const label = String(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent || '')
        .replace(/\s+/g, ' ').trim();
      const inVideoToolbar = Boolean(element.closest('#arc_toolbar_report,.video-toolbar-left,.video-toolbar-v1,[class*="video-toolbar" i]'));
      const hasVideoLikeClass = /(?:^|\s)video-like(?:\s|$)/i.test(className);
      const hasLikeLabel = /^(?:已点赞|取消点赞|点赞)(?:\s|$|\d)/.test(label);
      if (!inVideoToolbar && !hasVideoLikeClass && !hasLikeLabel) continue;

      const score = (inVideoToolbar ? 1000 : 0) + (hasVideoLikeClass ? 500 : 0)
        + (hasLikeLabel ? 100 : 0) - Math.max(0, rect.top) / 100;
      if (score > bestScore) {
        best = element;
        bestScore = score;
      }
    }

    if (!best) return false;
    best.setAttribute(actionAttr, actionToken);
    return true;
  }, { actionAttr: ACTION_ATTR, actionToken: token }).catch(() => false);

  return found ? page.locator(`[${ACTION_ATTR}="${token}"]`) : null;
}

async function isVideoLiked(likeButton) {
  return likeButton.evaluate((element) => {
    const className = String(element.className?.baseVal || element.className || '');
    const label = String(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent || '')
      .replace(/\s+/g, ' ').trim();
    return element.getAttribute('aria-pressed') === 'true'
      || /(?:^|\s)(?:on|active|liked)(?:\s|$)/i.test(className)
      || /(?:已点赞|取消点赞)/.test(label);
  }).catch(() => false);
}

async function autoLikeCurrentVideo(page, title, keyword, config) {
  let likeButton = null;
  for (let attempt = 0; attempt < 12 && !page.isClosed(); attempt += 1) {
    likeButton = await findVideoLikeButton(page);
    if (likeButton) break;
    await sleep(500);
  }

  if (!likeButton) {
    logger.warn(`标题命中点赞关键词“${keyword}”，但未找到视频点赞按钮`, title);
    await logger.saveScreenshot(page, config, 'video-like-button-not-found');
    return { handled: false, clicked: false, confirmed: false };
  }

  if (await isVideoLiked(likeButton)) {
    logger.info(`视频已经点赞，无需重复操作：${title}`);
    return { handled: true, clicked: false, confirmed: true };
  }

  await likeButton.scrollIntoViewIfNeeded().catch(() => {});
  await clickByCenter(page, likeButton, '视频点赞按钮');
  await sleep(1000);
  const confirmed = await isVideoLiked(likeButton);
  if (confirmed) logger.info(`自动点赞成功：${title}`);
  else logger.warn(`已点击视频点赞按钮，但页面状态未能确认：${title}`);
  return { handled: true, clicked: true, confirmed };
}

async function findCommentContainer(page) {
  let best = null;
  let bestScore = -Infinity;
  for (const selector of COMMENT_AREA_SELECTORS) {
    const candidates = page.locator(selector);
    const count = Math.min(await candidates.count().catch(() => 0), 30);
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth(index);
      const metrics = await candidate.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width < 180 || rect.height < 30 || style.display === 'none' || style.visibility === 'hidden') return null;
        return {
          area: Math.min(rect.width * rect.height, 2_000_000),
          top: rect.top,
          scrollable: /(auto|scroll|overlay)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 30
        };
      }).catch(() => null);
      if (!metrics) continue;
      const itemCount = await candidate.locator(COMMENT_ROOT_SELECTORS.join(',')).count().catch(() => 0);
      const score = itemCount * 10_000 + (metrics.scrollable ? 5000 : 0)
        + Math.min(metrics.area / 1000, 2000) + (selector === 'bili-comments' ? 3000 : 0)
        + (metrics.top > 200 ? 500 : 0);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
  }
  return best;
}

async function scrollToCommentArea(page, config) {
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const container = await findCommentContainer(page);
    if (container) {
      const box = await container.boundingBox().catch(() => null);
      const viewport = await getViewportSize(page);
      if (box && viewport && box.top > viewport.height * 0.72) {
        await page.mouse.move(Math.max(10, Math.min(viewport.width - 10, box.x + box.width / 2)), viewport.height * 0.7);
        await page.mouse.wheel(0, Math.min(config.scrollDistancePx, Math.max(250, box.y - viewport.height * 0.45)));
        await sleep(config.commentLoadWaitMs);
        continue;
      }
      await container.scrollIntoViewIfNeeded().catch(() => {});
      await sleep(config.commentLoadWaitMs);
      logger.info('找到评论区');
      return container;
    }

    logger.debug(`尚未找到评论区，向下滚动（${attempt}/10）`);
    const viewport = await getViewportSize(page);
    if (viewport) await page.mouse.move(viewport.width * 0.5, viewport.height * 0.75);
    await page.mouse.wheel(0, config.scrollDistancePx);
    await sleep(config.commentLoadWaitMs);
  }

  await logger.saveScreenshot(page, config, 'comment-area-not-found');
  throw new Error('尝试 10 次后仍未找到评论区');
}

async function scrollToMainCommentEditorArea(page, config) {
  await scrollToCommentArea(page, config);
  const result = await page.evaluate(() => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 120
        && rect.height > 12
        && rect.bottom > -240
        && rect.top < innerHeight + 240
        && style.display !== 'none'
        && style.visibility !== 'hidden';
    };
    const composedClosest = (element, matcher) => {
      let current = element;
      while (current) {
        if (current instanceof Element && current.matches?.(matcher)) return current;
        if (current.parentElement) current = current.parentElement;
        else {
          const root = current.getRootNode?.();
          current = root?.host instanceof Element ? root.host : null;
        }
      }
      return null;
    };
    const deepElements = (root) => {
      const output = [];
      const visit = (scope) => {
        if (!(scope instanceof Element || scope instanceof ShadowRoot)) return;
        for (const element of scope.querySelectorAll('*')) {
          output.push(element);
          if (element.shadowRoot) visit(element.shadowRoot);
        }
        if (scope instanceof Element && scope.shadowRoot) visit(scope.shadowRoot);
      };
      visit(root);
      return output;
    };

    let best = null;
    let bestScore = Infinity;
    for (const element of deepElements(document)) {
      if (!visible(element)) continue;
      if (composedClosest(element, 'header,nav,aside,[role="search"],[class*="search" i],[class*="danmu" i],[class*="barrage" i]')) continue;
      if (composedClosest(element, 'bili-comment-renderer,.reply-item,.root-reply-container,.sub-reply-container,.sub-reply-item,[class*="comment-item" i],[class*="reply-item" i]')) continue;
      const className = String(element.className?.baseVal || element.className || '');
      const tagName = String(element.tagName || '').toLowerCase();
      const text = normalize([
        element.getAttribute('placeholder'),
        element.getAttribute('aria-label'),
        element.getAttribute('data-placeholder'),
        element.getAttribute('title'),
        element.innerText,
        element.textContent
      ].filter(Boolean).join(' '));
      const strongTextHint = /(发一条友善的评论|这里需要.*评论|查重率.*评论|发表评论|写评论|说点什么|comment)/i.test(text);
      const classHint = /(?:comment|reply).*(?:box|input|editor|textarea)|(?:box|input|editor|textarea).*(?:comment|reply)/i.test(`${className} ${tagName}`);
      const genericCommentInputHint = /评论/.test(text) && classHint;
      if (!strongTextHint && !classHint && !genericCommentInputHint) continue;
      const rect = element.getBoundingClientRect();
      const score = rect.top
        + (strongTextHint ? -1000 : 0)
        + (classHint ? -300 : 0)
        + (rect.width > 300 ? -100 : 0);
      if (score < bestScore) {
        best = element;
        bestScore = score;
      }
    }

    let target = best;
    if (!target) {
      target = document.querySelector('bili-comments,#commentapp,#comment,.reply-wrap,.reply-warp,[class*="comment" i],[class*="reply" i]');
    }
    if (!(target instanceof Element)) return null;
    const rect = target.getBoundingClientRect();
    const top = Math.max(0, scrollY + rect.top - 150);
    scrollTo({ top, behavior: 'instant' });
    return {
      top,
      text: normalize(target.innerText || target.textContent).slice(0, 80),
      tagName: target.tagName,
      className: String(target.className?.baseVal || target.className || '').slice(0, 120)
    };
  }).catch(() => null);
  if (result) logger.debug('已定位到视频主评论输入区域', result);
  await sleep(Math.max(config.commentLoadWaitMs || 500, 700));
  return result;
}

async function findMainCommentInput(page, config) {
  await scrollToMainCommentEditorArea(page, config);
  const focused = await ensureRealEditableFocused(page).catch(() => null);
  if (focused) {
    logger.debug('已获取当前焦点中的主评论输入框');
    return focused;
  }
  const token = `main-comment-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const found = await page.evaluate(({ selector, attr, token }) => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const deepElements = (root, targetSelector) => {
      const output = [];
      const visit = (scope) => {
        if (!(scope instanceof Element || scope instanceof ShadowRoot)) return;
        for (const element of scope.querySelectorAll(targetSelector)) {
          output.push(element);
          if (element.shadowRoot) visit(element.shadowRoot);
        }
        if (scope instanceof Element && scope.shadowRoot) visit(scope.shadowRoot);
      };
      visit(root);
      return output;
    };
    const composedClosest = (element, matcher) => {
      let current = element;
      while (current) {
        if (current instanceof Element && current.matches?.(matcher)) return current;
        if (current.parentElement) current = current.parentElement;
        else {
          const root = current.getRootNode?.();
          current = root?.host instanceof Element ? root.host : null;
        }
      }
      return null;
    };
    const candidates = deepElements(document, selector);
    let best = null;
    let bestScore = Infinity;

    for (const element of candidates) {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width < 160 || rect.height < 18 || style.display === 'none' || style.visibility === 'hidden') continue;
      if (element.disabled || element.getAttribute('aria-disabled') === 'true') continue;
      if (rect.bottom <= 0 || rect.top >= innerHeight + 160) continue;
      if (composedClosest(element, 'header,nav,aside,[role="search"],[class*="search" i],[class*="danmu" i],[class*="barrage" i]')) continue;
      if (composedClosest(element, 'bili-comment-renderer,.reply-item,.root-reply-container,.sub-reply-container,.sub-reply-item,[class*="comment-item" i],[class*="reply-item" i]')) continue;

      const contextParts = [
        element.getAttribute('placeholder'),
        element.getAttribute('aria-label'),
        element.getAttribute('data-placeholder'),
        element.innerText,
        element.textContent
      ];
      let current = element;
      for (let depth = 0; current && depth < 5; depth += 1) {
        const text = normalize(current.innerText || current.textContent);
        if (text.length <= 360) contextParts.push(text);
        if (current.parentElement) current = current.parentElement;
        else {
          const root = current.getRootNode?.();
          current = root?.host instanceof Element ? root.host : null;
        }
      }
      const context = normalize(contextParts.filter(Boolean).join(' '));
      const className = String(element.className?.baseVal || element.className || '');
      const tagName = String(element.tagName || '').toLowerCase();
      const classHint = /(?:comment|reply).*(?:box|input|editor|textarea)|(?:box|input|editor|textarea).*(?:comment|reply)/i.test(`${className} ${tagName}`);
      const likelyMainComment = /(发一条友善的评论|这里需要.*评论|查重率.*评论|发表评论|写评论|说点什么|comment)/i.test(context)
        || classHint
        || (/评论/.test(context) && classHint);
      const replyContext = /回复\s*@|回复给|正在回复|replying\s+to/i.test(context);
      if (replyContext) continue;

      const score = rect.top
        + (likelyMainComment ? -900 : 0)
        + (rect.width > 300 ? -120 : 0)
        + (element === document.activeElement ? -500 : 0);
      if (score < bestScore) {
        best = element;
        bestScore = score;
      }
    }

    if (!best) return false;
    best.setAttribute(attr, token);
    return true;
  }, { selector: EDITOR_SELECTOR, attr: ACTIVE_EDITOR_ATTR, token }).catch(() => false);

  return found ? page.locator(`[${ACTIVE_EDITOR_ATTR}="${token}"]`) : null;
}

async function clickMainCommentPlaceholder(page, config) {
  await scrollToMainCommentEditorArea(page, config);
  const token = `main-comment-placeholder-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const found = await page.evaluate(({ attr, token }) => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const composedClosest = (element, matcher) => {
      let current = element;
      while (current) {
        if (current instanceof Element && current.matches?.(matcher)) return current;
        if (current.parentElement) current = current.parentElement;
        else {
          const root = current.getRootNode?.();
          current = root?.host instanceof Element ? root.host : null;
        }
      }
      return null;
    };
    const deepElements = (root) => {
      const output = [];
      const visit = (scope) => {
        if (!(scope instanceof Element || scope instanceof ShadowRoot)) return;
        for (const element of scope.querySelectorAll('button,div,span,a,[role="button"],textarea,input,[contenteditable]')) {
          output.push(element);
          if (element.shadowRoot) visit(element.shadowRoot);
        }
        if (scope instanceof Element && scope.shadowRoot) visit(scope.shadowRoot);
      };
      visit(root);
      return output;
    };
    let best = null;
    let bestScore = Infinity;
    for (const element of deepElements(document)) {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.width < 120 || rect.height < 12 || style.display === 'none' || style.visibility === 'hidden') continue;
      if (rect.bottom <= 0 || rect.top >= innerHeight + 180) continue;
      if (composedClosest(element, 'bili-comment-renderer,.reply-item,.root-reply-container,.sub-reply-container,.sub-reply-item,[class*="comment-item" i],[class*="reply-item" i]')) continue;
      if (composedClosest(element, 'header,nav,aside,[role="search"],[class*="search" i],[class*="danmu" i],[class*="barrage" i]')) continue;
      const className = String(element.className?.baseVal || element.className || '');
      const tagName = String(element.tagName || '').toLowerCase();
      const text = normalize([
        element.getAttribute('placeholder'),
        element.getAttribute('aria-label'),
        element.getAttribute('data-placeholder'),
        element.getAttribute('title'),
        element.innerText,
        element.textContent
      ].filter(Boolean).join(' '));
      const strongTextHint = /(发一条友善的评论|这里需要.*评论|查重率.*评论|发表评论|写评论|说点什么|comment)/i.test(text);
      const classHint = /(?:comment|reply).*(?:box|input|editor|textarea)|(?:box|input|editor|textarea).*(?:comment|reply)/i.test(`${className} ${tagName}`);
      const genericCommentInputHint = /评论/.test(text) && classHint;
      if (!strongTextHint && !classHint && !genericCommentInputHint) continue;
      if (/回复\s*@|回复给|正在回复|replying\s+to/i.test(text)) continue;
      const score = rect.top + (strongTextHint ? -600 : 0) + (classHint ? -200 : 0) + (text.length <= 80 ? -250 : 0) + (rect.width > 300 ? -100 : 0);
      if (score < bestScore) {
        best = element;
        bestScore = score;
      }
    }
    if (!best) return false;
    best.setAttribute(attr, token);
    return true;
  }, { attr: ACTION_ATTR, token }).catch(() => false);

  if (!found) return null;
  await clickByCenter(page, page.locator(`[${ACTION_ATTR}="${token}"]`), '视频主评论占位框');
  await sleep(650);
  const focused = await ensureRealEditableFocused(page).catch(() => null);
  if (focused) {
    logger.debug('点击主评论占位框后已获得输入焦点');
    return focused;
  }
  return null;
}

async function clickMainCommentByCoordinates(page, config) {
  const container = await scrollToCommentArea(page, config);
  const viewport = await getViewportSize(page);
  const box = await container?.boundingBox?.().catch(() => null);
  if (!viewport) return null;

  const points = [];
  if (box) {
    const x = Math.max(40, Math.min(viewport.width - 40, box.x + Math.min(Math.max(box.width * 0.42, 260), box.width - 80)));
    for (const offsetY of [86, 104, 122, 68]) {
      points.push({
        x,
        y: Math.max(40, Math.min(viewport.height - 40, box.y + offsetY))
      });
    }
  }
  points.push(
    { x: viewport.width * 0.38, y: viewport.height * 0.22 },
    { x: viewport.width * 0.38, y: viewport.height * 0.26 },
    { x: viewport.width * 0.42, y: viewport.height * 0.30 }
  );

  for (const point of points) {
    logger.debug('坐标兜底点击视频主评论框', point);
    await page.keyboard.press('Escape').catch(() => {});
    await page.mouse.move(point.x, point.y, { steps: 1 });
    await page.mouse.click(point.x, point.y);
    await sleep(750);
    if (await pageHasLoginDialog(page).catch(() => false)) {
      throw new LoginRequiredError('点击主评论框后弹出 B 站登录框，等待扫码/账号登录后继续');
    }
    const focused = await ensureRealEditableFocused(page).catch(() => null);
    if (focused) {
      logger.info('已通过坐标兜底找到视频主评论输入框');
      return focused;
    }
  }
  return null;
}

async function postTopLevelComment(page, context, state, config, commentText) {
  if (state.replyInProgress) throw new Error('已有自动回复任务正在执行');
  const text = String(commentText || '').trim();
  if (!text) return { sent: false, confirmed: false, skipped: true, reason: 'empty-comment' };
  state.replyInProgress = true;
  let submissionAttempted = false;
  try {
    await enforceReplyRateLimit(state, config);
    logger.info('准备在视频评论区发布点赞后主评论');
    await scrollToCommentArea(page, config);

    if (config.autoCommentAfterLike?.skipIfVisible !== false) {
      const existing = await page.getByText(text, { exact: true }).count().catch(() => 0);
      if (existing > 0) {
        logger.info('页面已存在相同主评论，本视频跳过重复发布');
        return { sent: false, confirmed: true, skipped: true, reason: 'already-visible' };
      }
    }

    if (await pageHasLoginDialog(page).catch(() => false)) {
      throw new LoginRequiredError('检测到 B 站登录弹窗，等待扫码/账号登录后继续');
    }

    let input = await findMainCommentInput(page, config);
    if (!input) {
      logger.debug('未直接找到视频主评论输入框，尝试点击主评论占位框后重试');
      input = await clickMainCommentPlaceholder(page, config);
    }
    if (!input) {
      logger.debug('仍未找到视频主评论输入框，尝试按评论区顶部坐标点击灰色评论框');
      input = await clickMainCommentByCoordinates(page, config);
    }
    if (!input) throw new Error('找不到视频主评论输入框');
    logger.info('找到视频主评论输入框');

    let filled = await pasteReplyText(page, context, input, text);
    let sentText = text;
    if (!filled) {
      logger.warn('主评论剪贴板粘贴失败，尝试单行键盘输入');
      sentText = text.replace(/\s*\n+\s*/g, ' ');
      filled = await typeReplyText(page, input, sentText);
    }
    if (!filled) throw new Error('主评论输入失败');

    if (await pageHasLoginDialog(page).catch(() => false)) {
      throw new LoginRequiredError('点击评论框后弹出 B 站登录框，等待扫码/账号登录后继续');
    }

    const sendButton = await waitForSendButtonNearInput(page, input, 5000);
    if (!sendButton) throw new Error('主评论输入后找不到发布按钮');
    if (!config.autoSend) {
      logger.warn('autoSend=false：点赞后主评论已填入，等待人工发送');
      return { sent: false, confirmed: false };
    }

    submissionAttempted = true;
    const result = await sendReply(page, input, config, sendButton, sentText);
    logger.info('点赞后主评论已点击发布');
    state.lastReplyAt = Date.now();
    state.replyTimestamps.push(state.lastReplyAt);
    if (!result.confirmed) throw new Error('点赞后主评论已点击发送，但无法确认是否成功');
    logger.info('点赞后主评论发布成功，继续向下扫描评论');
    await sleep(config.replyCooldownMs);
    return { sent: true, confirmed: true };
  } catch (error) {
    error.mainCommentSubmissionAttempted = submissionAttempted;
    throw error;
  } finally {
    state.replyInProgress = false;
  }
}

function validCommentLine(line) {
  if (line.length < 2 || line.length > 300) return false;
  if (/^(回复|Reply|分享|举报|删除|点赞|点踩|展开.*回复|收起.*回复|查看更多.*回复|共\s*\d+\s*条回复|\d+)$/i.test(line)) return false;
  if (/^(?:\d+\s*(?:秒|分钟|小时|天|周|月|年)前|\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?)(?:\s*[·•]\s*\S+)?$/.test(line)) return false;
  return true;
}

async function getCommentText(commentHandle) {
  const contents = commentHandle.locator(COMMENT_CONTENT_SELECTOR);
  const contentCount = Math.min(await contents.count().catch(() => 0), 20);
  for (let index = 0; index < contentCount; index += 1) {
    const text = normalizeText(await contents.nth(index).innerText().catch(() => ''));
    if (validCommentLine(text)) return text;
  }

  const raw = await commentHandle.innerText().catch(() => '');
  const lines = String(raw).split(/\n+/).map(normalizeText).filter(validCommentLine);
  return lines.sort((a, b) => b.length - a.length)[0] || '';
}

async function findGenericVisibleComments(page) {
  const scan = await page.evaluate(({ idAttr }) => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const validLine = (line) => {
      if (line.length < 2 || line.length > 300) return false;
      if (/^(回复|Reply|分享|举报|删除|点赞|点踩|展开.*回复|收起.*回复|查看更多.*回复|共\s*\d+\s*条回复|\d+)$/i.test(line)) return false;
      if (/^(?:\d+\s*(?:秒|分钟|小时|天|周|月|年)前|\d{1,4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?)(?:\s*[·•]\s*\S+)?$/.test(line)) return false;
      return true;
    };
    const visible = (element, margin = 100) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0
        && rect.bottom > -margin && rect.top < innerHeight + margin
        && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const composedParent = (element) => {
      if (element.parentElement) return element.parentElement;
      const root = element.getRootNode?.();
      return root && root.host instanceof Element ? root.host : null;
    };
    const deepElements = (root, selector = '*') => {
      const output = [];
      const seen = new Set();
      const visit = (scope) => {
        if (!scope?.querySelectorAll) return;
        for (const element of scope.querySelectorAll(selector)) {
          if (!seen.has(element)) {
            seen.add(element);
            output.push(element);
          }
        }
        for (const element of scope.querySelectorAll('*')) {
          if (element.shadowRoot) visit(element.shadowRoot);
        }
      };
      visit(root);
      return output;
    };
    const exactLabel = (element) => normalize(
      element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent
    );
    const replyControlsInside = (root) => deepElements(root, 'button,a,[role="button"],div,span')
      .filter((element) => /^(回复|Reply)$/i.test(exactLabel(element)) && visible(element));

    const scanRoot = [
      'bili-comments', '#commentapp', '#comment', '.reply-wrap', '.reply-list',
      '[class*="comment-container"]', '[class*="comment-list"]'
    ].map((selector) => document.querySelector(selector))
      .find((element) => element && visible(element, innerHeight)) || document;
    const allElements = deepElements(scanRoot);
    const replyControls = allElements.filter((element) => {
      if (!/^(回复|Reply)$/i.test(exactLabel(element)) || !visible(element)) return false;
      if (element.closest?.('header,nav,[role="search"],[class*="header" i],[class*="search" i]')) return false;
      return true;
    }).slice(0, 250);
    const roots = [];
    const seenRoots = new Set();

    for (const replyControl of replyControls) {
      const replyRect = replyControl.getBoundingClientRect();
      let current = replyControl;
      let root = null;
      for (let depth = 0; depth < 12; depth += 1) {
        current = composedParent(current);
        if (!(current instanceof Element)) break;
        const rect = current.getBoundingClientRect();
        if (rect.width < 180 || rect.height < 45 || rect.height > 900 || !visible(current)) continue;
        if (rect.top > replyRect.top - 14) continue;

        const lines = [current, ...deepElements(current)]
          .flatMap((element) => String(element.innerText || element.textContent || '').split(/\n+/))
          .map(normalize).filter(validLine);
        if (!lines.length) continue;
        const replyCount = replyControlsInside(current).length;
        if (replyCount > 4) continue;
        root = current;
        break;
      }
      if (!root || seenRoots.has(root)) continue;
      seenRoots.add(root);
      roots.push({ root, replyControl });
    }

    const chooseText = (root, replyControl) => {
      const knownSelectors = [
        'bili-rich-text', '.reply-content', '[class*="reply-content"]',
        '[class*="comment-content"]', '[class*="message-content"]',
        '[part*="content"]', '#content'
      ].join(',');
      const known = deepElements(root, knownSelectors)
        .map((element) => ({ element, text: normalize(element.innerText || element.textContent) }))
        .find(({ element, text }) => visible(element, 300) && validLine(text));
      if (known) return known.text;

      const replyRect = replyControl.getBoundingClientRect();
      const candidates = [root, ...deepElements(root)].map((element) => {
        if (!visible(element, 300)) return null;
        const text = normalize(element.innerText || element.textContent);
        if (!validLine(text)) return null;
        const sameTextChild = [...element.children].some((child) => normalize(child.innerText || child.textContent) === text);
        if (sameTextChild) return null;

        const rect = element.getBoundingClientRect();
        const meta = `${element.tagName} ${element.id || ''} ${String(element.className?.baseVal || element.className || '')} ${element.getAttribute('part') || ''}`;
        let score = Math.min(text.length, 100);
        if (/(?:content|message|body|text)/i.test(meta)) score += 140;
        if (/^(P|ARTICLE)$/i.test(element.tagName)) score += 30;
        if (/(?:user|name|avatar|time|date|action|like|reply|button|badge|level|info)/i.test(meta)) score -= 170;
        if (rect.bottom <= replyRect.top + 12) score += 35;
        if (/[，。！？?!,.：:]/.test(text)) score += 15;
        return { text, score };
      }).filter(Boolean).sort((a, b) => b.score - a.score);
      return candidates[0]?.text || '';
    };

    const records = roots.map(({ root, replyControl }) => {
      let id = root.getAttribute(idAttr);
      if (!id) {
        id = `comment-generic-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        root.setAttribute(idAttr, id);
      }
      return { id, text: chooseText(root, replyControl) };
    }).filter((record) => validLine(record.text));
    return {
      records,
      diagnostics: { elements: allElements.length, replyControls: replyControls.length, roots: roots.length }
    };
  }, { idAttr: COMMENT_ID_ATTR }).catch((genericScanError) => {
    logger.debug('通用评论扫描失败', genericScanError.message);
    return { records: [], diagnostics: null };
  });
  if (!scan.records.length && scan.diagnostics?.replyControls) {
    logger.debug('通用扫描找到回复控件但未定位到评论正文', scan.diagnostics);
  }
  return scan.records;
}

async function findCommentItems(page) {
  const records = [];
  const seenIds = new Set();
  const seenHashes = new Set();
  const selectors = [...COMMENT_ROOT_SELECTORS, 'bili-comment-thread-renderer'];

  for (const selector of selectors) {
    const candidates = page.locator(selector);
    const count = Math.min(await candidates.count().catch(() => 0), 500);
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth(index);
      const visible = await candidate.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 120 && rect.height > 20
          && rect.bottom > -100 && rect.top < innerHeight + 100
          && style.display !== 'none' && style.visibility !== 'hidden';
      }).catch(() => false);
      if (!visible) continue;

      const id = await candidate.evaluate((element, attr) => {
        let value = element.getAttribute(attr);
        if (!value) {
          value = `comment-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          element.setAttribute(attr, value);
        }
        return value;
      }, COMMENT_ID_ATTR).catch(() => '');
      if (!id || seenIds.has(id)) continue;

      const text = await getCommentText(candidate);
      if (!validCommentLine(text)) continue;
      const hash = textHash(text);
      if (seenHashes.has(hash)) continue;
      seenIds.add(id);
      seenHashes.add(hash);
      records.push({ id, text, hash });
    }
  }

  const genericRecords = await findGenericVisibleComments(page);
  for (const record of genericRecords) {
    if (!record.id || seenIds.has(record.id) || !validCommentLine(record.text)) continue;
    const hash = textHash(record.text);
    if (seenHashes.has(hash)) continue;
    seenIds.add(record.id);
    seenHashes.add(hash);
    records.push({ ...record, hash });
  }
  return records;
}

async function findVisibleCommentItems(page) {
  return findCommentItems(page);
}

async function getDeepVisibleTextNodes(page) {
  return page.evaluate(() => {
    const output = [];
    const visited = new Set();
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const visit = (scope) => {
      if (!scope?.querySelectorAll || output.length >= 2000) return;
      for (const element of scope.querySelectorAll('*')) {
        if (visited.has(element)) continue;
        visited.add(element);
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width > 0 && rect.height > 0 && rect.bottom > -150 && rect.top < innerHeight + 150
          && style.display !== 'none' && style.visibility !== 'hidden') {
          const text = normalize(element.innerText || element.textContent);
          const childHasSameText = [...element.children].some((child) => normalize(child.innerText || child.textContent) === text);
          if (text && text.length <= 500 && !childHasSameText) {
            output.push({
              text,
              tag: element.tagName,
              x: Math.round(rect.x),
              y: Math.round(rect.y),
              width: Math.round(rect.width),
              height: Math.round(rect.height)
            });
          }
        }
        if (element.shadowRoot) visit(element.shadowRoot);
        if (element.tagName === 'SLOT') {
          for (const assigned of element.assignedElements?.({ flatten: true }) || []) visit(assigned);
        }
        if (element.tagName === 'IFRAME') {
          try {
            if (element.contentDocument) visit(element.contentDocument);
          } catch {}
        }
        if (output.length >= 2000) break;
      }
    };
    visit(document);
    return output;
  }).catch((error) => {
    logger.debug('递归读取可见文本失败', error.message);
    return [];
  });
}

async function expandVisibleReplies(page, config, maxPasses = 8) {
  let expanded = 0;
  for (let pass = 0; pass < Math.max(0, maxPasses); pass += 1) {
    const candidates = page.locator([
      'button',
      'a',
      '[role="button"]',
      '[class*="view-more"]',
      '[class*="more-reply"]',
      '[class*="expand"]'
    ].join(','));
    const count = Math.min(await candidates.count().catch(() => 0), 300);
    let clicked = false;
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth(index);
      const text = normalizeText(await candidate.innerText().catch(() => ''));
      if (text.length > 40 || /收起/.test(text)) continue;
      if (!/^(?:展开.*回复|查看.*回复|更多回复|共\s*\d+\s*条回复.*)$/i.test(text)) continue;
      if (!await candidate.isVisible().catch(() => false)) continue;
      await clickByCenter(page, candidate, '展开回复按钮').catch(() => {});
      await sleep(Math.min(config.commentExpandWaitMs || config.commentLoadWaitMs, 400));
      expanded += 1;
      clicked = true;
      break;
    }
    if (!clicked) break;
  }
  if (expanded) logger.debug(`已展开 ${expanded} 组楼中楼回复`);
}

async function moveCommentSearchViewport(page, config, action) {
  const container = await findCommentContainer(page);
  if (!container) return false;

  if (action === 'restart') {
    await container.evaluate((element) => {
      const style = getComputedStyle(element);
      const elementScrollable = /(auto|scroll|overlay)/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 30;
      if (elementScrollable) element.scrollTop = 0;
      const absoluteTop = scrollY + element.getBoundingClientRect().top;
      scrollTo({ top: Math.max(0, absoluteTop - 140), behavior: 'instant' });
    });
    await sleep(config.commentLocateWaitMs || 300);
    logger.debug('评论定位已回到评论区顶部，重新向下搜索');
    return true;
  }

  const box = await container.boundingBox().catch(() => null);
  const viewport = await getViewportSize(page);
  if (box && viewport) {
    const x = Math.max(24, Math.min(viewport.width - 24, box.x + Math.min(Math.max(box.width * 0.18, 90), box.width - 24)));
    const y = Math.max(24, Math.min(viewport.height - 24, Math.max(box.y + 120, viewport.height * 0.72)));
    await page.keyboard.press('Escape').catch(() => {});
    await page.mouse.move(x, y, { steps: 1 });
  }
  const baseDistance = Math.max(400, Math.abs(Number(config.scrollDistancePx) || 1400));
  const multiplier = action === 'up' ? Math.max(1, Number(config.commentSearchUpMultiplier) || 2) : 1;
  await page.mouse.wheel(0, action === 'up' ? -baseDistance * multiplier : baseDistance);
  await sleep(config.commentLocateWaitMs || 300);
  logger.debug(`评论定位向${action === 'up' ? '上' : '下'}搜索`);
  return true;
}

async function findReplyButtonForComment(page, commentHandle) {
  const token = `reply-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const found = await commentHandle.evaluate((comment, { attr, token }) => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0
        && rect.bottom > 0 && rect.top < innerHeight
        && style.display !== 'none' && style.visibility !== 'hidden';
    };
    const composedParent = (element) => {
      if (element.parentElement) return element.parentElement;
      const root = element.getRootNode?.();
      return root && root.host instanceof Element ? root.host : null;
    };
    const deepElements = (root, selector) => {
      const output = [];
      const visit = (scope) => {
        if (!(scope instanceof Element || scope instanceof ShadowRoot)) return;
        for (const element of scope.querySelectorAll(selector)) {
          output.push(element);
          if (element.shadowRoot) visit(element.shadowRoot);
        }
        if (scope instanceof Element && scope.shadowRoot) visit(scope.shadowRoot);
      };
      visit(root);
      return output;
    };

    const contentSelector = 'bili-rich-text,.reply-content,[class*="reply-content"],[class*="comment-content"],[part*="content"],#content';
    const content = deepElements(comment, contentSelector)[0];
    const commentRect = (content || comment).getBoundingClientRect();
    const candidates = new Set();
    let scope = comment;
    for (let depth = 0; scope && depth <= 6; depth += 1, scope = composedParent(scope)) {
      for (const element of deepElements(scope, 'button,div,span,a,[role="button"]')) {
        const label = normalize(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent);
        if (/^(回复|Reply)$/i.test(label) && visible(element)) candidates.add(element);
      }
      if (candidates.size) break;
    }
    const ranked = [...candidates].map((element) => {
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      return { element, score: Math.hypot(x - (commentRect.left + commentRect.width * 0.25), rect.top - commentRect.bottom) };
    }).sort((a, b) => a.score - b.score);
    if (!ranked[0]) return false;
    ranked[0].element.setAttribute(attr, token);
    return true;
  }, { attr: ACTION_ATTR, token }).catch(() => false);
  return found ? page.locator(`[${ACTION_ATTR}="${token}"]`) : null;
}

async function locateCommentElementByApiComment(page, comment, config) {
  const message = normalizeText(comment?.message);
  if (!message) return null;
  const snippets = [...new Set([
    message,
    message.slice(0, 40),
    message.slice(0, 25),
    message.slice(0, 15)
  ].filter((text) => text.length >= 2))];
  const attempts = Math.max(1, config.commentLocateAttempts || 15);
  const attemptOffset = Math.max(0, Number(config.commentLocateAttemptOffset) || 0);
  const totalAttempts = Math.max(attempts, Number(config.commentLocateTotalAttempts) || attempts);
  let expandedReplies = false;
  logger.info('正在页面定位命中评论', { rpid: comment.rpid, message });

  for (let round = 0; round < attempts; round += 1) {
    for (const snippet of snippets) {
      const matches = page.getByText(snippet, { exact: false });
      const count = Math.min(await matches.count().catch(() => 0), 40);
      for (let index = 0; index < count; index += 1) {
        const candidate = matches.nth(index);
        const usable = await candidate.evaluate((element, expected) => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
          const excluded = Boolean(element.closest('header,nav,aside,[role="search"],[class*="recommend" i],[class*="search" i],[class*="video-card" i]'));
          return !excluded && text.includes(expected)
            && rect.width > 20 && rect.height > 8
            && rect.bottom > -120 && rect.top < innerHeight + 120
            && style.display !== 'none' && style.visibility !== 'hidden';
        }, snippet).catch(() => false);
        if (!usable) continue;
        const token = `api-text-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        await candidate.evaluate((element, { attr, value }) => element.setAttribute(attr, value), {
          attr: API_COMMENT_TEXT_ATTR,
          value: token
        });
        logger.info('已找到命中评论 DOM', { rpid: comment.rpid, snippet });
        return page.locator(`[${API_COMMENT_TEXT_ATTR}="${token}"]`);
      }
    }

    const globalAttempt = attemptOffset + round;
    if (round === 0 || (round + 1) % 5 === 0) {
      logger.warn('接口已命中评论，但当前页面暂未渲染，继续滚动寻找', {
        rpid: comment.rpid,
        message,
        attempt: globalAttempt + 1,
        maxAttempts: totalAttempts
      });
    }

    if (!expandedReplies && comment.root) {
      expandedReplies = true;
      const expanded = await expandVisibleReplies(page, config, config.commentExpandPassesPerLocate || 1);
      if (expanded && round < attempts - 1) continue;
    }

    if (globalAttempt + 1 < totalAttempts) {
      let action = 'down';
      if (globalAttempt === 2 || globalAttempt === 3) action = 'up';
      else if (globalAttempt === 4) action = 'restart';
      await moveCommentSearchViewport(page, config, action).catch(async () => {
        await page.mouse.wheel(0, action === 'up' ? -config.scrollDistancePx : config.scrollDistancePx);
        await sleep(config.commentLocateWaitMs || 300);
      });
    }
  }
  return null;
}

async function findCommentContainerFromTextHandle(page, textHandle) {
  const token = `api-container-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const found = await textHandle.evaluate((textElement, { attr, value }) => {
    const normalize = (input) => String(input || '').replace(/\s+/g, ' ').trim();
    const composedParent = (element) => {
      if (element.parentElement) return element.parentElement;
      const root = element.getRootNode?.();
      return root?.host instanceof Element ? root.host : null;
    };
    const deepReplyButtons = (root) => {
      const output = [];
      const visit = (scope) => {
        if (!scope?.querySelectorAll) return;
        for (const element of scope.querySelectorAll('button,a,div,span,[role="button"]')) {
          const label = normalize(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent);
          if (/^(回复|Reply)$/i.test(label)) output.push(element);
          if (element.shadowRoot) visit(element.shadowRoot);
        }
        if (scope instanceof Element && scope.shadowRoot) visit(scope.shadowRoot);
      };
      visit(root);
      return output;
    };
    let current = textElement;
    for (let depth = 0; depth < 9; depth += 1) {
      current = composedParent(current);
      if (!(current instanceof Element) || current === document.body || current === document.documentElement) break;
      if (current.closest?.('aside,[class*="recommend" i]')) continue;
      const rect = current.getBoundingClientRect();
      if (rect.width < 180 || rect.height < 35 || rect.height > 900) continue;
      if (!deepReplyButtons(current).length) continue;
      current.setAttribute(attr, value);
      return true;
    }
    return false;
  }, { attr: API_COMMENT_CONTAINER_ATTR, value: token }).catch(() => false);
  return found ? page.locator(`[${API_COMMENT_CONTAINER_ATTR}="${token}"]`) : null;
}

function distanceBetweenBoxes(a, b) {
  const ax = a.x + a.width / 2;
  const ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2;
  const by = b.y + b.height / 2;
  return Math.hypot(ax - bx, ay - by);
}

async function findReplyButtonNearCommentText(page, commentTextHandle, commentContainer = null) {
  if (commentContainer) {
    const inside = await findReplyButtonForComment(page, commentContainer);
    if (inside) return inside;
  }
  const textBox = await commentTextHandle.boundingBox().catch(() => null);
  if (!textBox) return null;
  const replyElements = page.getByText('回复', { exact: true });
  const count = Math.min(await replyElements.count().catch(() => 0), 300);
  let best = null;
  let bestScore = Infinity;
  for (let index = 0; index < count; index += 1) {
    const candidate = replyElements.nth(index);
    const box = await candidate.boundingBox().catch(() => null);
    if (!box) continue;
    const usable = await candidate.evaluate((element) => {
      const text = String(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent || '')
        .replace(/\s+/g, ' ').trim();
      return /^(回复|Reply)$/i.test(text)
        && !element.closest('header,nav,aside,[role="search"],[class*="recommend" i],[class*="search" i]');
    }).catch(() => false);
    if (!usable) continue;
    const verticalOffset = box.y - (textBox.y + textBox.height);
    if (verticalOffset < -40 || verticalOffset > 180) continue;
    const score = distanceBetweenBoxes(textBox, box) + (verticalOffset < 0 ? 150 : 0);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  if (!best) return null;
  const token = `reply-near-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await best.evaluate((element, { attr, value }) => element.setAttribute(attr, value), { attr: ACTION_ATTR, value: token });
  return page.locator(`[${ACTION_ATTR}="${token}"]`);
}

async function snapshotEditors(page) {
  const editors = page.locator(EDITOR_SELECTOR);
  const count = Math.min(await editors.count().catch(() => 0), 100);
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = await editors.nth(index).evaluate((element, attr) => {
      let value = element.getAttribute(attr);
      if (!value) {
        value = `editor-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        element.setAttribute(attr, value);
      }
      return value;
    }, EDITOR_ID_ATTR).catch(() => '');
    if (id) ids.push(id);
  }
  return ids;
}

async function getActiveElementInfo(page) {
  return page.evaluate(() => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return {
      activeTag: active?.tagName || '',
      activeRole: active?.getAttribute?.('role') || '',
      activeContenteditable: active?.getAttribute?.('contenteditable') || '',
      activePlaceholder: active?.getAttribute?.('placeholder') || active?.getAttribute?.('data-placeholder') || '',
      activeText: String(active?.innerText || active?.textContent || '').slice(0, 300)
    };
  });
}

async function ensureRealEditableFocused(page) {
  const token = `focused-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const focusedToken = await page.evaluate(({ attr, token }) => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (!(active instanceof Element)) return '';
    const tag = active.tagName.toLowerCase();
    const type = String(active.getAttribute('type') || '').toLowerCase();
    const editable = String(active.getAttribute('contenteditable') || '').toLowerCase();
    const isEditable = tag === 'textarea'
      || (tag === 'input' && !['button', 'submit', 'checkbox', 'radio', 'hidden'].includes(type))
      || editable === 'true' || editable === 'plaintext-only'
      || active.getAttribute('role') === 'textbox';
    if (!isEditable) return '';

    let current = active;
    while (current) {
      if (current.matches?.('header,[role="search"],[class*="search" i],[class*="danmu" i],[class*="barrage" i],[class*="subtitle" i]')) return '';
      if (current.parentElement) current = current.parentElement;
      else {
        const root = current.getRootNode?.();
        current = root?.host instanceof Element ? root.host : null;
      }
    }
    const existing = active.getAttribute(attr);
    if (existing) return existing;
    active.setAttribute(attr, token);
    return token;
  }, { attr: ACTIVE_EDITOR_ATTR, token });
  return focusedToken ? page.locator(`[${ACTIVE_EDITOR_ATTR}="${focusedToken}"]`) : null;
}

async function describeEditor(editor, commentBox, beforeIds) {
  return editor.evaluate((element, { box, before, idAttr }) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    if (rect.width < 40 || rect.height < 16 || style.display === 'none' || style.visibility === 'hidden') return null;
    if (element.disabled || element.getAttribute('aria-disabled') === 'true') return null;

    let deepActive = document.activeElement;
    while (deepActive?.shadowRoot?.activeElement) deepActive = deepActive.shadowRoot.activeElement;
    const isActive = deepActive === element || element.contains(deepActive);
    const id = element.getAttribute(idAttr) || '';
    const isNew = !id || !before.includes(id);
    const contextParts = [element.getAttribute('placeholder'), element.getAttribute('aria-label'), element.getAttribute('data-placeholder')];
    let current = element;
    let excluded = false;
    for (let depth = 0; current && depth < 7; depth += 1) {
      if (current.matches?.('header,[role="search"],[class*="search" i],[class*="danmu" i],[class*="barrage" i]')) excluded = true;
      const text = String(current.innerText || current.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length <= 500) contextParts.push(text);
      if (current.parentElement) current = current.parentElement;
      else {
        const root = current.getRootNode?.();
        current = root?.host instanceof Element ? root.host : null;
      }
    }
    const context = contextParts.filter(Boolean).join(' ');
    const replyContext = /回复\s*@|回复给|正在回复|回复|replying\s+to/i.test(context);
    const likelyCommentEditor = /回复|评论|发一条友善的评论|reply|comment/i.test(context);
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const commentCenterX = box.x + box.width / 2;
    const commentCenterY = box.y + box.height / 2;
    const distance = Math.hypot(centerX - commentCenterX, centerY - commentCenterY);
    if (excluded || distance > 1000) return null;
    return { isActive, isNew, replyContext, likelyCommentEditor, distance };
  }, { box: commentBox, before: beforeIds, idAttr: EDITOR_ID_ATTR }).catch(() => null);
}

async function findReplyInputAfterClick(page, commentHandle, editorIdsBeforeClick = [], timeoutMs = 6500) {
  const commentBox = await commentHandle.boundingBox();
  if (!commentBox) return null;
  await sleep(650);
  console.log('[ReplyInputDebug]', await getActiveElementInfo(page).catch(() => ({})));

  const focused = await ensureRealEditableFocused(page);
  if (focused) {
    const focusedBox = await focused.boundingBox().catch(() => null);
    if (focusedBox) {
      const distance = Math.hypot(
        focusedBox.x + focusedBox.width / 2 - (commentBox.x + commentBox.width / 2),
        focusedBox.y + focusedBox.height / 2 - (commentBox.y + commentBox.height / 2)
      );
      if (distance < 1000) return focused;
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const editors = page.locator(EDITOR_SELECTOR);
    const count = Math.min(await editors.count().catch(() => 0), 100);
    let best = null;
    let bestScore = Infinity;
    for (let index = 0; index < count; index += 1) {
      const editor = editors.nth(index);
      const description = await describeEditor(editor, commentBox, editorIdsBeforeClick);
      if (!description) continue;
      if (!description.isActive && !description.isNew && !description.replyContext && !description.likelyCommentEditor) continue;
      const score = description.distance
        + (description.isActive ? -1600 : 0)
        + (description.isNew ? -1200 : 0)
        + (description.replyContext ? -1100 : 0)
        + (description.likelyCommentEditor ? -400 : 0);
      if (score < bestScore) {
        best = editor;
        bestScore = score;
      }
    }
    if (best) {
      const token = `active-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await best.evaluate((element, { attr, token }) => element.setAttribute(attr, token), { attr: ACTIVE_EDITOR_ATTR, token });
      return page.locator(`[${ACTIVE_EDITOR_ATTR}="${token}"]`);
    }
    await sleep(150);
  }
  return null;
}

async function readEditorValue(inputHandle) {
  return inputHandle.evaluate((element) => String(
    'value' in element ? element.value : element.innerText || element.textContent || ''
  ).trim());
}

async function typeReplyText(page, inputHandle, text) {
  await clickByCenter(page, inputHandle, '回复输入框');
  await sleep(300);
  if (!await ensureRealEditableFocused(page)) throw new Error('回复输入框点击后未获得真实焦点');
  const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
  await page.keyboard.press(selectAllKey);
  await page.keyboard.press('Backspace');
  try {
    await page.keyboard.type(text, { delay: 50 });
  } catch (keyboardError) {
    logger.warn('真实键盘输入失败', keyboardError.message);
    return false;
  }
  await sleep(500);
  return (await readEditorValue(inputHandle)).includes(text);
}

async function pasteReplyText(page, context, inputHandle, text) {
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.bilibili.com' });
  } catch (permissionError) {
    logger.debug('剪贴板权限授权失败，继续尝试浏览器剪贴板', permissionError.message);
  }
  await clickByCenter(page, inputHandle, '回复输入框');
  await sleep(300);
  if (!await ensureRealEditableFocused(page)) throw new Error('粘贴前回复输入框未获得真实焦点');
  const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
  const pasteKey = process.platform === 'darwin' ? 'Meta+V' : 'Control+V';
  await page.keyboard.press(selectAllKey);
  await page.keyboard.press('Backspace');
  try {
    await page.evaluate(async (replyText) => navigator.clipboard.writeText(replyText), text);
    await page.keyboard.press(pasteKey);
  } catch (clipboardError) {
    logger.warn('剪贴板粘贴失败', clipboardError.message);
    return false;
  }
  await sleep(500);
  return (await readEditorValue(inputHandle)).includes(text);
}

async function waitForSendButtonNearInput(page, inputHandle, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const token = `send-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const found = await inputHandle.evaluate((input, { attr, token }) => {
      const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
      const composedParent = (element) => {
        if (element.parentElement) return element.parentElement;
        const root = element.getRootNode?.();
        return root?.host instanceof Element ? root.host : null;
      };
      const deepElements = (scope) => {
        const output = [];
        const visit = (root) => {
          if (!(root instanceof Element || root instanceof ShadowRoot)) return;
          for (const element of root.querySelectorAll('button,div,span,a,[role="button"],svg')) {
            output.push(element);
            if (element.shadowRoot) visit(element.shadowRoot);
          }
          if (root instanceof Element && root.shadowRoot) visit(root.shadowRoot);
        };
        visit(scope);
        return output;
      };
      const inputRect = input.getBoundingClientRect();
      const candidates = new Set();
      let scope = input;
      for (let depth = 0; scope && depth <= 8; depth += 1, scope = composedParent(scope)) {
        for (let rawElement of deepElements(scope)) {
          if (rawElement.tagName.toLowerCase() === 'svg') {
            rawElement = rawElement.closest('button,[role="button"],a,div,span') || rawElement;
          }
          const element = rawElement;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') continue;
          if (element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true') continue;
          const label = normalize(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent);
          const className = String(element.className?.baseVal || element.className || '');
          const labeled = /^(发布|回复|发送|评论|Send|Post)$/i.test(label);
          const classHint = /(?:send|submit|publish|pub-btn)/i.test(className) && label.length <= 20;
          if (!labeled && !classHint) continue;
          if (/(表情|图片|取消|清空|emoji|image|cancel)/i.test(`${label} ${className}`)) continue;
          const centerX = rect.left + rect.width / 2;
          const centerY = rect.top + rect.height / 2;
          const near = centerX >= inputRect.left - 120 && centerX <= inputRect.right + 320
            && centerY >= inputRect.top - 180 && centerY <= inputRect.bottom + 180;
          if (near) candidates.add(element);
        }
        if (candidates.size) break;
      }
      const ranked = [...candidates].map((element) => {
        const rect = element.getBoundingClientRect();
        const label = normalize(element.getAttribute('aria-label') || element.getAttribute('title') || element.innerText || element.textContent);
        const exactBonus = /^(发布|发送|Send|Post)$/i.test(label)
          ? -1300
          : (/^(回复|评论)$/i.test(label) ? -800 : 0);
        return {
          element,
          score: Math.hypot(rect.left + rect.width / 2 - inputRect.right, rect.top + rect.height / 2 - (inputRect.top + inputRect.height / 2)) + exactBonus
        };
      }).sort((a, b) => a.score - b.score);
      if (!ranked[0]) return false;
      ranked[0].element.setAttribute(attr, token);
      return true;
    }, { attr: ACTION_ATTR, token }).catch(() => false);
    if (found) return page.locator(`[${ACTION_ATTR}="${token}"]`);
    await sleep(150);
  }
  return null;
}

async function isDisabled(locator) {
  return locator.evaluate((element) => Boolean(
    element.disabled || element.getAttribute('aria-disabled') === 'true' || element.matches(':disabled')
  ));
}

async function confirmReplySent(page, inputHandle, replyText, previousValue, previousReplyCount) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (!await inputHandle.count().catch(() => 0)) return true;
    const current = await readEditorValue(inputHandle).catch(() => previousValue);
    if (!current || (previousValue && current !== previousValue && !current.includes(replyText))) return true;
    const replyVisible = await page.getByText(replyText, { exact: true }).count().catch(() => 0);
    if (replyVisible > previousReplyCount) return true;
    await sleep(200);
  }
  return false;
}

async function sendReply(page, inputHandle, config, sendButton = null, replyText = config.replyText) {
  const previousValue = await readEditorValue(inputHandle);
  const previousReplyCount = await page.getByText(replyText, { exact: true }).count().catch(() => 0);
  sendButton ||= await waitForSendButtonNearInput(page, inputHandle, 5000);
  if (!sendButton) throw new Error('找不到发布按钮');
  const deadline = Date.now() + 5000;
  while (await isDisabled(sendButton).catch(() => true) && Date.now() < deadline) await sleep(150);
  if (await isDisabled(sendButton).catch(() => true)) throw new Error('输入后发送按钮未激活');
  logger.info('找到发布按钮，准备点击');
  await clickByCenter(page, sendButton, '发布按钮');
  await sleep(1000);
  const confirmed = await confirmReplySent(page, inputHandle, replyText, previousValue, previousReplyCount);
  return { clicked: true, confirmed };
}

async function enforceReplyRateLimit(state, config) {
  while (true) {
    const now = Date.now();
    state.replyTimestamps = state.replyTimestamps.filter((value) => now - value < 60_000);
    if (state.replyTimestamps.length < config.maxRepliesPerMinute) break;
    const waitMs = Math.max(0, 60_000 - (now - state.replyTimestamps[0])) + 250;
    logger.warn(`已达到每分钟 ${config.maxRepliesPerMinute} 条回复上限，等待 ${Math.ceil(waitMs / 1000)} 秒`);
    await sleep(waitMs);
  }
  const cooldownLeft = config.replyCooldownMs - (Date.now() - state.lastReplyAt);
  if (cooldownLeft > 0) await sleep(cooldownLeft);
}

async function handleAutoReply(page, context, commentHandle, commentText, keyword, state, config, options = {}) {
  if (state.replyInProgress) throw new Error('已有自动回复任务正在执行');
  if (!await commentHandle.count().catch(() => 0)) throw new Error('目标评论已离开页面');
  state.replyInProgress = true;
  const replyText = options.replyText || config.replyText;
  const debugSnapshots = { beforeClick: null, afterClick: null };
  try {
    logger.info('命中关键词', { keyword, commentText, ruleName: options.ruleName || '默认回复' });
    logger.info('准备回复目标评论');
    await enforceReplyRateLimit(state, config);
    await commentHandle.scrollIntoViewIfNeeded();
    await commentHandle.evaluate((element) => {
      element.setAttribute('data-codex-bili-reply-target', 'true');
      element.style.outline = '3px solid #fb7299';
      element.style.outlineOffset = '3px';
      element.style.backgroundColor = 'rgba(251, 114, 153, 0.10)';
    });

    const editorsBefore = await snapshotEditors(page);
    debugSnapshots.beforeClick = await logger.captureScreenshot(page, config);
    const replyButton = options.replyButton || await findReplyButtonForComment(page, commentHandle);
    if (!replyButton) throw new Error('找不到回复按钮');
    logger.info('点击回复按钮');
    await clickByCenter(page, replyButton, '回复按钮');
    logger.info('已点击回复按钮');
    await sleep(650);
    if (await pageHasLoginDialog(page).catch(() => false)) {
      throw new LoginRequiredError('点击回复按钮后弹出 B 站登录框，等待扫码/账号登录后继续');
    }
    debugSnapshots.afterClick = await logger.captureScreenshot(page, config);

    const input = await findReplyInputAfterClick(page, commentHandle, editorsBefore);
    if (!input) throw new Error('点击回复后找不到输入框');
    logger.info('找到回复输入框');

    logger.info('使用真实键盘输入回复内容');
    const typed = await typeReplyText(page, input, replyText);
    let sendButton = typed ? await waitForSendButtonNearInput(page, input, 2500) : null;
    if (!typed || !sendButton) {
      logger.warn('键盘输入未激活发送按钮，尝试剪贴板粘贴');
      const pasted = await pasteReplyText(page, context, input, replyText);
      if (!pasted) throw new Error('真实键盘输入和剪贴板粘贴均失败');
      sendButton = await waitForSendButtonNearInput(page, input, 5000);
    }
    if (!sendButton) throw new Error('输入后发送按钮未激活');
    logger.info('已输入回复内容');

    if (!config.autoSend) {
      logger.warn('autoSend=false：回复内容已填入，等待人工发送');
      return { sent: false, confirmed: false };
    }

    const result = await sendReply(page, input, config, sendButton, replyText);
    logger.info('已点击发布');
    state.lastReplyAt = Date.now();
    state.replyTimestamps.push(state.lastReplyAt);
    if (!result.confirmed) throw new Error('已点击发送，但无法确认是否成功');
    logger.info('回复成功，继续扫描', { keyword, commentText });
    await sleep(config.replyCooldownMs);
    return { sent: true, confirmed: true };
  } catch (replyError) {
    replyError.replyDebugSnapshots = debugSnapshots;
    throw replyError;
  } finally {
    state.replyInProgress = false;
  }
}

async function sendReplyByApi(page, comment, state, config) {
  if (state.replyInProgress) throw new Error('已有自动回复任务正在执行');
  const oid = String(comment.oid || state.currentOid || '');
  const rpid = String(comment.rpid || '');
  const replyText = String(comment.replyText || '');
  if (!oid || !rpid || !replyText) throw new Error('接口兜底回复缺少 oid、rpid 或回复内容');
  if (String(state.currentOid || '') !== oid) throw new Error('当前视频已切换，取消接口兜底回复');

  state.replyInProgress = true;
  try {
    await enforceReplyRateLimit(state, config);
    logger.warn('页面无法定位需求评论，改用精确评论 ID 定向回复', {
      oid,
      rpid,
      root: comment.root || rpid,
      parent: rpid,
      ruleName: comment.ruleName,
      message: comment.message
    });
    const responseResult = await page.evaluate(async ({ videoOid, targetRpid, rootRpid, type, message }) => {
      const csrfCookie = document.cookie.split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('bili_jct='));
      const csrf = csrfCookie ? decodeURIComponent(csrfCookie.slice('bili_jct='.length)) : '';
      if (!csrf) return { code: -111, message: '缺少 bili_jct CSRF Cookie' };
      const body = new URLSearchParams({
        oid: videoOid,
        type: String(type || 1),
        root: rootRpid,
        parent: targetRpid,
        message,
        plat: '1',
        csrf,
        csrf_token: csrf
      });
      try {
        const response = await fetch('https://api.bilibili.com/x/v2/reply/add', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
          body: body.toString()
        });
        return await response.json();
      } catch (error) {
        return { code: -1, message: error.message };
      }
    }, {
      videoOid: oid,
      targetRpid: rpid,
      rootRpid: String(comment.root || rpid),
      type: Number(comment.type || 1),
      message: replyText
    });

    const code = Number(responseResult?.code);
    const message = String(responseResult?.message || responseResult?.msg || '未知错误');
    if (code === -101) throw new LoginRequiredError('接口兜底回复时检测到 B 站需要登录');
    if (code === -509 || code === 12015) {
      throw new PauseAutomationError(`接口兜底回复触发频率限制或验证码：${message}`);
    }
    if (code === 12051) {
      logger.info('目标评论下已存在相同回复，按已处理继续', { oid, rpid });
      return { sent: false, confirmed: true, duplicate: true, via: 'api' };
    }
    if (code !== 0) throw new Error(`接口兜底回复失败（${code}）：${message}`);

    state.lastReplyAt = Date.now();
    state.replyTimestamps.push(state.lastReplyAt);
    logger.info('接口兜底定向回复成功', { oid, rpid, ruleName: comment.ruleName });
    await sleep(config.replyCooldownMs);
    return { sent: true, confirmed: true, via: 'api' };
  } finally {
    state.replyInProgress = false;
  }
}

async function handleApiMatchedComment(page, context, comment, state, config) {
  const perRoundAttempts = Math.max(1, config.commentLocateAttemptsPerQueueRound || 3);
  const key = comment.key || commentApiKey(comment);
  const attemptOffset = state.commentLocateAttempts.get(key) || 0;
  const textHandle = await locateCommentElementByApiComment(page, comment, {
    ...config,
    commentLocateAttempts: perRoundAttempts,
    commentLocateAttemptOffset: attemptOffset,
    commentLocateTotalAttempts: config.commentLocateAttempts || 15
  });
  if (!textHandle) return { status: 'pending', attempts: perRoundAttempts };

  const commentContainer = await findCommentContainerFromTextHandle(page, textHandle);
  const target = commentContainer || textHandle;
  const replyButton = await findReplyButtonNearCommentText(page, textHandle, commentContainer);
  if (!replyButton) throw new Error('已找到接口命中评论，但找不到附近的回复按钮');
  const result = await handleAutoReply(
    page,
    context,
    target,
    comment.message,
    comment.keyword,
    state,
    config,
    { replyButton, replyText: comment.replyText, ruleName: comment.ruleName }
  );
  return { status: 'handled', result };
}

async function prioritizeVisibleMatchedComment(page, state, config) {
  if (state.matchedCommentQueue.length < 2) return 0;
  const maxCandidates = Math.min(
    state.matchedCommentQueue.length,
    Math.max(5, config.visibleQueueCandidateLimit || 60)
  );
  const entries = state.matchedCommentQueue.slice(0, maxCandidates).map((comment, index) => ({
    index,
    snippet: normalizeText(comment.message).slice(0, 40)
  })).filter((entry) => entry.snippet.length >= 2);
  const visibleIndex = await page.evaluate((targets) => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const visited = new Set();
    const visit = (scope) => {
      if (!scope?.querySelectorAll) return -1;
      for (const element of scope.querySelectorAll('*')) {
        if (visited.has(element)) continue;
        visited.add(element);
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width > 20 && rect.height > 8 && rect.height < Math.max(900, innerHeight * 1.5)
          && rect.bottom > -120 && rect.top < innerHeight + 120
          && style.display !== 'none' && style.visibility !== 'hidden'
          && !element.closest('header,nav,aside,[role="search"],[class*="recommend" i],[class*="search" i],[class*="video-card" i]')) {
          const text = normalize(element.innerText || element.textContent);
          if (text && text.length <= 800) {
            const match = targets.find((target) => text.includes(target.snippet));
            if (match) return match.index;
          }
        }
        if (element.shadowRoot) {
          const nested = visit(element.shadowRoot);
          if (nested >= 0) return nested;
        }
      }
      return -1;
    };
    return visit(document);
  }, entries).catch(() => -1);

  if (visibleIndex > 0) {
    const [visibleComment] = state.matchedCommentQueue.splice(visibleIndex, 1);
    state.matchedCommentQueue.unshift(visibleComment);
    logger.debug('优先处理当前视口中已经渲染的命中评论', {
      rpid: visibleComment.rpid,
      queueIndex: visibleIndex
    });
  }
  return visibleIndex;
}

async function processMatchedCommentQueue(page, context, state = pageCommentApiStates.get(page), config = {}) {
  if (!state || state.replyInProgress || !state.matchedCommentQueue.length) return { handled: 0, pending: 0, failed: 0 };
  const limit = Math.max(1, config.maxQueueItemsPerRound || 1);
  const result = { handled: 0, pending: 0, failed: 0 };

  for (let index = 0; index < limit && state.matchedCommentQueue.length; index += 1) {
    await prioritizeVisibleMatchedComment(page, state, config);
    const comment = state.matchedCommentQueue.shift();
    const key = comment.key || commentApiKey(comment);
    state.queuedCommentIds.delete(key);
    if (state.processedCommentIds.has(key) || state.failedCommentIds.has(key)) continue;

    try {
      let outcome = await handleApiMatchedComment(page, context, comment, state, config);
      if (outcome.status === 'pending') {
        const attempts = (state.commentLocateAttempts.get(key) || 0) + outcome.attempts;
        state.commentLocateAttempts.set(key, attempts);
        const fallbackAttempts = Math.max(1,
          Number(config.apiReplyFallback?.afterLocateAttempts) || Number(config.commentLocateAttempts) || 15);
        if (config.apiReplyFallback?.enabled === true && config.autoSend && attempts >= fallbackAttempts) {
          outcome = {
            status: 'handled',
            result: await sendReplyByApi(page, comment, state, config)
          };
        } else if (attempts < (config.commentLocateAttempts || 15)) {
          state.matchedCommentQueue.push(comment);
          state.queuedCommentIds.add(key);
          result.pending += 1;
        } else {
          const deferrals = state.commentLocateDeferrals.get(key) || 0;
          const maxDeferrals = Math.max(0, config.commentLocateMaxDeferrals ?? 2);
          const noGrowthLimit = Math.max(1, config.maxApiRoundsWithoutGrowth || 10);
          const searchStillGrowing = !state.lastScrollAtBottom
            && !state.apiIsEnd
            && !state.apiPrefetchLimitReached
            && state.apiRoundsWithoutGrowth < noGrowthLimit;
          if (searchStillGrowing || deferrals < maxDeferrals) {
            state.commentLocateAttempts.set(key, Math.min(5, Math.max(0, (config.commentLocateAttempts || 15) - 2)));
            if (!searchStillGrowing) state.commentLocateDeferrals.set(key, deferrals + 1);
            state.matchedCommentQueue.push(comment);
            state.queuedCommentIds.add(key);
            result.pending += 1;
            logger.debug('评论暂未渲染，延后处理并继续扫描页面', {
              rpid: comment.rpid,
              atBottom: state.lastScrollAtBottom,
              apiLimitReached: state.apiPrefetchLimitReached,
              noGrowthRounds: state.apiRoundsWithoutGrowth,
              deferrals: searchStillGrowing ? deferrals : deferrals + 1
            });
            continue;
          }
          state.failedCommentIds.add(key);
          state.lastFailureReason = '接口命中评论在页面中累计定位失败';
          result.failed += 1;
          logger.warn('接口命中评论超过最大定位次数，跳过并继续', {
            rpid: comment.rpid,
            message: comment.message,
            attempts
          });
          await logger.saveScreenshot(page, config, 'api-comment-not-rendered');
        }
        if (outcome.status === 'pending') continue;
      }

      state.processedCommentIds.add(key);
      state.commentLocateAttempts.delete(key);
      state.commentLocateDeferrals.delete(key);
      if (outcome.result?.sent && outcome.result?.confirmed) {
        state.repliedCount += 1;
        state.consecutiveFailures = 0;
        markSuccessfullyRepliedComment(key, config, {
          rpid: comment.rpid,
          oid: comment.oid,
          message: comment.message,
          ruleName: comment.ruleName
        });
        await markCurrentVideoCommented(page, config, state, {
          reason: 'reply-comment',
          commentText: comment.replyText,
          matchedComment: comment.message
        });
      }
      result.handled += 1;
    } catch (replyError) {
      if (replyError instanceof LoginRequiredError) {
        state.matchedCommentQueue.unshift(comment);
        state.queuedCommentIds.add(key);
        throw replyError;
      }
      state.failedCommentIds.add(key);
      state.consecutiveFailures += 1;
      state.lastFailureReason = replyError.message;
      result.failed += 1;
      await reportReplyFailure(page, config, replyError, await getCurrentVideoTitle(page), comment.keyword, comment.message);
      if (state.consecutiveFailures >= config.maxContinuousReplyFailures) {
        throw new PauseAutomationError(`连续自动回复失败 ${state.consecutiveFailures} 次，脚本已暂停`);
      }
    }
  }
  return result;
}

function logCommentPipelineStatus(state, domVisibleCount) {
  const visibleText = Number.isFinite(Number(domVisibleCount))
    ? String(domVisibleCount)
    : '未采样（API后台模式，屏幕位置可能不同步）';
  logger.info(`是否监听到评论接口：${state.apiResponseSeen ? '是' : '否'}`);
  logger.info(`接口后台缓存评论数：${state.apiCommentMap.size}`);
  logger.info(`接口后台命中评论数：${state.apiMatchedCount}`);
  logger.info(`页面当前可见评论数：${visibleText}`);
  logger.info(`待回复队列数：${state.matchedCommentQueue.length}`);
  logger.info(`已回复数量：${state.repliedCount}`);
  logger.info(`失败数量：${state.failedCommentIds.size}`);
  logger.info(`最近失败原因：${state.lastFailureReason || '无'}`);
}

async function collectReplyDiagnostics(page) {
  const activeElementInfo = await getActiveElementInfo(page).catch(() => ({}));
  const visibleEditorsCount = await page.locator(EDITOR_SELECTOR).evaluateAll((elements) => elements.filter((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }).length).catch(() => 0);
  const sendButtonsCount = await page.getByText(/^(发布|回复|发送|评论|Send|Post)$/i).count().catch(() => 0);
  return { activeElementInfo, visibleEditorsCount, sendButtonsCount };
}

async function reportReplyFailure(page, config, replyError, videoTitle, keyword, commentText) {
  const reason = replyError?.message || String(replyError);
  const details = {
    reason,
    videoTitle,
    keyword,
    commentText,
    url: page.url(),
    ...await collectReplyDiagnostics(page)
  };
  console.warn('[BilibiliAutoReplyFailed]', details);
  logger.warn('回复失败原因', details);
  const current = await logger.captureScreenshot(page, config);
  const snapshots = replyError?.replyDebugSnapshots || {};
  const prefix = `reply-failed-${reason}`;
  logger.saveScreenshotBuffer(snapshots.beforeClick || current, config, `${prefix}-before-click`);
  logger.saveScreenshotBuffer(snapshots.afterClick || current, config, `${prefix}-after-click`);
  logger.saveScreenshotBuffer(current, config, `${prefix}-final`);
}

async function scrollCommentContainer(page, config) {
  const container = await findCommentContainer(page);
  if (!container) {
    await logger.saveScreenshot(page, config, 'comment-container-not-found');
    throw new Error('找不到评论区容器');
  }

  const snapshot = () => container.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      elementScrollable: /(auto|scroll|overlay)/.test(style.overflowY)
        && element.scrollHeight > element.clientHeight + 30,
      elementTop: element.scrollTop,
      elementHeight: element.scrollHeight,
      elementClient: element.clientHeight,
      windowTop: scrollY,
      documentHeight: Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight || 0
      ),
      viewportHeight: innerHeight
    };
  });

  const changed = (left, right) => ({
    elementMoved: right.elementTop !== left.elementTop,
    elementGrew: right.elementHeight !== left.elementHeight,
    windowMoved: right.windowTop !== left.windowTop,
    documentGrew: right.documentHeight !== left.documentHeight
  });

  const before = await snapshot();
  const box = await container.boundingBox();
  const viewport = await getViewportSize(page);
  if (box && viewport) {
    const x = Math.max(24, Math.min(viewport.width - 24, box.x + Math.min(Math.max(box.width * 0.18, 90), box.width - 24)));
    const y = Math.max(24, Math.min(viewport.height - 24, Math.max(box.y + 120, viewport.height * 0.72)));
    await page.keyboard.press('Escape').catch(() => {});
    await page.mouse.move(x, y, { steps: 1 });
  }
  await page.mouse.wheel(0, config.scrollDistancePx);
  await sleep(config.scrollIntervalMs);

  let after = await snapshot();
  let movement = changed(before, after);
  let recovered = false;
  const recovery = config.scrollRecovery || {};

  if (recovery.enabled !== false && !Object.values(movement).some(Boolean)) {
    const upwardDistance = Math.max(120, Number(recovery.upwardDistancePx) || 360);
    const recoveryWait = Math.max(80, Number(recovery.waitMs) || 220);
    logger.debug('检测到评论滚动停滞，自动上移一点后重新下滑');
    await page.mouse.wheel(0, -upwardDistance);
    await sleep(recoveryWait);
    await page.mouse.wheel(0, Math.max(config.scrollDistancePx, upwardDistance) + upwardDistance);
    await sleep(Math.max(config.scrollIntervalMs, recoveryWait));
    after = await snapshot();
    movement = changed(before, after);
    recovered = true;
  }

  const moved = Object.values(movement).some(Boolean);
  const elementAtBottom = after.elementHeight - after.elementTop - after.elementClient < 100;
  const windowAtBottom = after.documentHeight - after.windowTop - after.viewportHeight < 120;
  const usedElementScroller = movement.elementMoved && !movement.windowMoved;
  const bottomText = await detectCommentBottomText(page, config).catch(() => '');
  const atBottom = Boolean(bottomText) || (usedElementScroller ? elementAtBottom : windowAtBottom);
  return {
    moved,
    atBottom,
    bottomText,
    recovered,
    scrollTarget: usedElementScroller ? 'element' : 'window'
  };
}

async function pageHasRiskControl(page) {
  return page.evaluate(() => {
    const selectors = [
      '[role="dialog"]',
      '[class*="captcha" i]',
      '[id*="captcha" i]',
      '[class*="verify" i]',
      '[class*="risk" i]'
    ];
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        const text = String(element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
        if (rect.width > 100 && rect.height > 50 && style.display !== 'none' && style.visibility !== 'hidden'
          && /(验证码|安全验证|滑块验证|操作过于频繁|访问频繁|请完成验证)/.test(text)) return true;
      }
    }
    return [...document.querySelectorAll('iframe')].some((frame) => /captcha|verify|risk/i.test(frame.src || ''));
  });
}

async function pageHasLoginPrompt(page) {
  return page.evaluate(() => [...document.querySelectorAll('button,[role="button"],a,div,span')].some((element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const label = String(element.getAttribute('aria-label') || element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim();
    const className = String(element.className?.baseVal || element.className || '');
    const inHeader = Boolean(element.closest('header,.bili-header,#internationalHeader,[class*="header-wrap" i]'));
    const loginClass = /(?:header.*login|login.*entry|login-btn)/i.test(className);
    return /^(登录|立即登录|扫码登录)$/.test(label)
      && (inHeader || loginClass)
      && rect.top >= 0 && rect.top < 140 && rect.width > 0 && rect.height > 0
      && style.display !== 'none' && style.visibility !== 'hidden';
  }));
}

async function pageHasLoginDialog(page) {
  return page.evaluate(() => {
    const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const selectors = [
      '[role="dialog"]',
      '[class*="login" i]',
      '[class*="passport" i]',
      '[class*="modal" i]',
      '[class*="popup" i]'
    ];
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        if (rect.width < 260 || rect.height < 180 || style.display === 'none' || style.visibility === 'hidden') continue;
        const text = normalize(element.innerText || element.textContent);
        if (/(扫描二维码登录|扫码登录|密码登录|短信登录|请输入账号|请输入密码|微信登录|微博登录|QQ登录)/.test(text)) {
          return true;
        }
      }
    }
    return false;
  });
}

async function pageNeedsLogin(page) {
  const [prompt, dialog] = await Promise.all([
    pageHasLoginPrompt(page).catch(() => false),
    pageHasLoginDialog(page).catch(() => false)
  ]);
  return Boolean(prompt || dialog);
}

async function waitForUserLogin(page, config) {
  let lastNoticeAt = 0;
  while (!page.isClosed()) {
    const loginNeeded = await pageNeedsLogin(page).catch(() => false);
    if (!loginNeeded) {
      logger.info('登录检查通过；脚本继续运行。');
      return;
    }
    if (Date.now() - lastNoticeAt >= 10_000) {
      logger.warn('检测到需要登录 B 站，已暂停自动点击；请手动扫码/账号登录，登录完成后脚本会继续。');
      lastNoticeAt = Date.now();
    }
    await sleep(1500);
    if (!page.url().startsWith('https://www.bilibili.com/')) {
      await page.goto(config.startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    }
  }
  throw new PauseAutomationError('浏览器页面已关闭');
}

async function installDomChangeMonitor(page) {
  await page.evaluate(() => {
    if (window.__codexBiliDomObserver) return;
    window.__codexBiliDomVersion = 0;
    window.__codexBiliDomObserver = new MutationObserver(() => {
      window.__codexBiliDomVersion += 1;
    });
    window.__codexBiliDomObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'title', 'style']
    });
  });
}

async function getPageIdentity(page) {
  return {
    url: page.url(),
    title: await getCurrentVideoTitle(page).catch(() => ''),
    domVersion: await page.evaluate(() => window.__codexBiliDomVersion || 0).catch(() => 0)
  };
}

function resetVideoState(state) {
  state.processedDomIds.clear();
  state.processedComments.clear();
  state.failedComments.clear();
  state.scannedCount = 0;
  state.consecutiveFailures = 0;
  state.replyInProgress = false;
  state.apiCommentMap.clear();
  state.matchedCommentQueue.length = 0;
  state.queuedCommentIds.clear();
  state.processedCommentIds.clear();
  state.failedCommentIds.clear();
  state.commentLocateAttempts.clear();
  state.commentLocateDeferrals.clear();
  state.apiResponseSeen = false;
  state.apiResponseCount = 0;
  state.apiMatchedCount = 0;
  state.apiNextCursor = 0;
  state.apiFetchPage = 1;
  state.apiFetchRequests = 0;
  state.apiIsEnd = false;
  state.apiPrefetchLimitReached = false;
  state.apiPrefetchToken += 1;
  state.apiPrefetchRunning = false;
  state.apiRoundsWithoutGrowth = 0;
  state.apiNoGrowthReported = false;
  state.currentBvid = '';
  state.currentOid = '';
  state.currentVideoScanStartedAt = 0;
  state.currentVideoNoNewCommentRounds = 0;
  state.currentVideoNoNewApiCommentRounds = 0;
  state.currentVideoNoNewMatchedRounds = 0;
  state.lastFinishApiCommentCount = -1;
  state.lastFinishDomVisibleCount = -1;
  state.lastFinishMatchedCount = -1;
  state.scanLoopRound = 0;
  state.lastScrollAtBottom = false;
  state.apiNoGrowthAfterLimitRounds = 0;
  state.pendingQueueAtBottomRounds = 0;
  state.lastBottomText = '';
  state.repliedCount = 0;
  state.lastFailureReason = '';
}

async function scanCurrentVideo(page, context, initialIdentity, state, config) {
  setAutomationState(state, 'SCAN_COMMENTS');
  state.currentBvid = await getCurrentBvid(page);
  state.currentOid = await getCurrentOidFromPageOrApi(page, state, state.currentBvid);
  logger.info('当前视频信息', {
    bvid: state.currentBvid || '(未获取到)',
    oid: state.currentOid || '(未获取到)',
    title: initialIdentity.title
  });
  await scrollToCommentArea(page, config);
  state.currentVideoScanStartedAt = Date.now();
  logger.info('发现目标视频，启动 API 评论读取 + 页面真实回复', initialIdentity.title);
  logger.info('开始扫描评论');

  if (state.currentOid) {
    startCommentApiPrefetch(page, state, config);
  } else {
    state.lastFailureReason = '未获取到当前视频 oid，等待页面评论接口响应';
    logger.warn(state.lastFailureReason, { bvid: state.currentBvid });
  }

  while (!page.isClosed()) {
    state.scanLoopRound += 1;
    if (await pageHasRiskControl(page)) {
      throw new PauseAutomationError('检测到验证码或平台风控，已暂停；请人工处理后重新启动');
    }
    if (await pageNeedsLogin(page).catch(() => false)) {
      throw new LoginRequiredError('扫描评论时检测到 B 站需要登录');
    }
    const current = await getPageIdentity(page);
    if (current.url !== initialIdentity.url || current.title !== initialIdentity.title) {
      logger.info('检测到 URL 或标题变化，停止当前视频扫描并重新判断');
      return;
    }

    setAutomationState(state, 'PROCESS_REPLY_QUEUE');
    await processMatchedCommentQueue(page, context, state, config);
    setAutomationState(state, 'SCAN_COMMENTS');
    const useDomFallback = !state.apiResponseSeen && !state.apiCommentMap.size;
    const comments = useDomFallback ? await findCommentItems(page) : [];
    if (useDomFallback) logger.debug(`DOM 兜底本轮发现 ${comments.length} 条可见评论`);

    // 只有接口尚未拿到任何评论时，才使用旧 DOM 读取作为兜底。
    if (!state.apiCommentMap.size) {
      for (const record of comments) {
        if (state.processedDomIds.has(record.id) || state.processedComments.has(record.hash) || state.failedComments.has(record.hash)) continue;
        state.processedDomIds.add(record.id);
        state.processedComments.add(record.hash);
        state.scannedCount += 1;
        const persistentDomKey = `dom-${textHash(`${page.url()}\n${record.text}`)}`;
        let decision = classifyReplyIntent(record.text, config);
        if (decision.match && hasSuccessfullyRepliedComment(persistentDomKey, config)) {
          decision = {
            shouldReply: false,
            reason: '该评论此前已成功回复，跳过重复发送',
            match: null
          };
        }
        logger.observeComment({
          source: 'dom',
          message: record.text,
          url: page.url()
        }, decision, config);
        const ruleMatch = decision.match;
        if (!ruleMatch) continue;

        const commentHandle = page.locator(`[${COMMENT_ID_ATTR}="${record.id}"]`);
        try {
          const result = await handleAutoReply(
            page,
            context,
            commentHandle,
            record.text,
            ruleMatch.keyword,
            state,
            config,
            { replyText: ruleMatch.replyText, ruleName: ruleMatch.ruleName }
          );
          if (result.sent && result.confirmed) {
            state.consecutiveFailures = 0;
            state.repliedCount += 1;
            markSuccessfullyRepliedComment(persistentDomKey, config, {
              message: record.text,
              ruleName: ruleMatch.ruleName
            });
            await markCurrentVideoCommented(page, config, state, {
              reason: 'dom-reply-comment',
              commentText: ruleMatch.replyText,
              matchedComment: record.text
            });
          }
        } catch (replyError) {
          if (replyError instanceof LoginRequiredError) throw replyError;
          state.failedComments.add(record.hash);
          state.consecutiveFailures += 1;
          state.lastFailureReason = replyError.message;
          await reportReplyFailure(page, config, replyError, initialIdentity.title, ruleMatch.keyword, record.text);
          if (state.consecutiveFailures >= config.maxContinuousReplyFailures) {
            throw new PauseAutomationError(`连续自动回复失败 ${state.consecutiveFailures} 次，脚本已暂停`);
          }
        }
      }
    }

    const domVisibleCount = useDomFallback ? comments.length : null;
    logCommentPipelineStatus(state, domVisibleCount);

    if (state.currentOid) startCommentApiPrefetch(page, state, config);

    const loadResult = await triggerCommentApiLoading(page, state, config);
    const bottomText = loadResult.bottomText || await detectCommentBottomText(page, config);
    const bottomDetected = loadResult.atBottom === true || Boolean(bottomText) || state.apiIsEnd === true;
    state.lastBottomText = bottomText;
    state.lastScrollAtBottom = bottomDetected;
    const skippedAtBottom = skipUnrenderedQueueAtBottomIfNeeded(state, config, {
      atBottom: bottomDetected,
      bottomText
    });
    if (skippedAtBottom) logger.info(`页面到底后已跳过无法定位评论数：${skippedAtBottom}`);
    setAutomationState(state, 'DETECT_COMMENT_FINISHED');
    const finishResult = await isCurrentVideoCommentScanFinished(page, state, config, {
      domVisibleCount,
      atBottom: bottomDetected,
      bottomText
    });
    if (finishResult.finished) {
      if (finishResult.noComments) logger.info('当前视频没有可扫描评论，切换下一个 Codex 视频');
      setAutomationState(state, 'SWITCH_NEXT_VIDEO');
      await finishCurrentVideoAndSwitchNext(page, state, config, finishResult);
      return;
    }
    setAutomationState(state, 'SCAN_COMMENTS');
    if (bottomDetected && !state.matchedCommentQueue.length) {
      logger.debug('评论区暂时到底，等待接口数据或用户切换视频');
      await sleep(Math.max(config.commentLoadWaitMs, 1200));
    }
  }
}

async function runBilibiliAutomation(page, context, config) {
  if (primaryAutomationPage && !primaryAutomationPage.isClosed() && primaryAutomationPage !== page) {
    logger.info('已有主自动化标签页，忽略额外标签页', page.url());
    return;
  }
  primaryAutomationPage = page;
  page.once('close', () => {
    if (primaryAutomationPage === page) primaryAutomationPage = null;
  });
  const state = Object.assign(createCommentApiState(), {
    processedDomIds: new Set(),
    processedComments: new Set(),
    failedComments: new Set(),
    replyTimestamps: [],
    lastReplyAt: 0,
    consecutiveFailures: 0,
    scannedCount: 0,
    replyInProgress: false,
    autoLikeHandledUrls: new Set(),
    autoCommentRetryCounts: new Map()
  });
  setAutomationState(state, 'START');
  pageCommentApiStates.set(page, state);
  attachBilibiliCommentResponseListener(page, state, config);

  let previousIdentity = { url: '', title: '', domVersion: -1 };
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await installDomChangeMonitor(page).catch(() => {});

  while (!page.isClosed()) {
    try {
      await installDomChangeMonitor(page).catch(() => {});
      if (await pageHasRiskControl(page)) {
        throw new PauseAutomationError('检测到验证码或平台风控，已暂停；请人工处理后重新启动');
      }
      if (await pageNeedsLogin(page).catch(() => false)) {
        setAutomationState(state, 'WAIT_LOGIN');
        await waitForUserLogin(page, config);
        continue;
      }

      const identity = await getPageIdentity(page);
      const pageChanged = identity.url !== previousIdentity.url || identity.title !== previousIdentity.title;
      if (pageChanged) {
        resetVideoState(state);
        logger.info('当前视频标题', identity.title || '(尚未读取到)');
        logger.info(`当前地址：${identity.url}`);
        previousIdentity = identity;
      } else if (identity.domVersion !== previousIdentity.domVersion) {
        previousIdentity.domVersion = identity.domVersion;
        logger.debug('检测到页面 DOM 变化，重新检查当前页面');
      }

      setAutomationState(state, 'CHECK_PAGE_TYPE');
      if (pageChanged) logger.info(`当前页面类型：${getPageType(identity.url)}`);
      const target = await isTargetVideo(page, config);
      if (pageChanged) logger.info(`是否为目标视频：${target.isTarget ? '是' : '否'}`);
      if (!target.isVideoPage) {
        if (config.autoOpenVideo?.enabled === false) {
          if (pageChanged) logger.info('当前不是视频页，自动找视频功能已关闭');
          await sleep(1500);
          continue;
        }
        setAutomationState(state, 'FIND_TARGET_VIDEO');
        logger.info('当前不是视频页，开始自动查找 Codex 视频');
        let opened = false;
        if (config.autoOpenVideo?.scanCurrentPageFirst !== false) {
          setAutomationState(state, 'OPEN_TARGET_VIDEO');
          opened = await openTargetVideoFromCurrentPage(page, config);
        }
        if (!opened && config.autoOpenVideo?.searchWhenNotFound !== false) {
          setAutomationState(state, 'FIND_TARGET_VIDEO');
          opened = await openTargetVideoFromSearch(page, config);
        }
        if (!opened && config.autoOpenVideo?.searchWhenNotFound === false) {
          await sleep(config.autoOpenVideo?.retryIntervalMs || 10_000);
        }
        continue;
      }

      markVideoVisited(identity.url);
      const recentCommentRecord = getRecentCommentRecord(identity.url, config);
      if (recentCommentRecord) {
        setAutomationState(state, 'SWITCH_NEXT_VIDEO');
        logger.info(`${getCommentHistoryConfig(config).skipWithinDays} 天内已评论过当前视频，跳过评论并切换下一个视频`, {
          bvid: extractBvidFromUrl(identity.url),
          lastCommentedAt: recentCommentRecord.lastCommentedAt,
          expiresAt: recentCommentRecord.expiresAt
        });
        await openNextTargetVideo(page, config);
        continue;
      }
      if (isVideoFinished(identity.url)) {
        setAutomationState(state, 'SWITCH_NEXT_VIDEO');
        logger.info('当前视频已经扫描完成，准备切换下一个视频');
        await openNextTargetVideo(page, config);
        continue;
      }

      setAutomationState(state, 'CHECK_VIDEO_TITLE');
      const autoLikeKeyword = config.autoLike === true
        ? findKeyword(target.title, config.autoLikeKeywords || [])
        : '';
      if (autoLikeKeyword && !state.autoLikeHandledUrls.has(identity.url)) {
        try {
          const likeResult = await autoLikeCurrentVideo(page, target.title, autoLikeKeyword, config);
          if (likeResult.handled) state.autoLikeHandledUrls.add(identity.url);
        } catch (likeError) {
          if (likeError instanceof LoginRequiredError || likeError instanceof PauseAutomationError) throw likeError;
          logger.warn('自动点赞失败，本次继续扫描评论', likeError.message);
          await logger.saveScreenshot(page, config, 'video-like-or-main-comment-failed');
        }
      }
      if (autoLikeKeyword
        && state.autoLikeHandledUrls.has(identity.url)
        && config.autoCommentAfterLike?.enabled !== false
        && !state.autoCommentedUrls.has(identity.url)) {
        let praiseReservation = null;
        try {
          praiseReservation = config.autoCommentAfterLike?.praise?.enabled === true
            ? reserveUniquePraiseComment(extractBvidFromUrl(identity.url), config)
            : { text: config.autoCommentAfterLike?.commentText, isNew: true };
          const mainCommentText = praiseReservation.text;
          if (!praiseReservation.isNew) {
            logger.info('赞美评论历史已记录，本视频不再重复发布', {
              bvid: extractBvidFromUrl(identity.url),
              text: mainCommentText
            });
            state.autoCommentedUrls.add(identity.url);
          } else {
            logger.info('本视频点赞后赞美评论', { text: mainCommentText });
            const commentResult = await postTopLevelComment(
              page,
              context,
              state,
              config,
              mainCommentText
            );
            if (commentResult.confirmed || commentResult.skipped) {
              state.autoCommentedUrls.add(identity.url);
              state.autoCommentRetryCounts.delete(identity.url);
            }
            if (commentResult.confirmed) {
              if (config.autoCommentAfterLike?.praise?.enabled === true) {
                markPraiseCommentPublished(praiseReservation.bvid, mainCommentText, config);
              }
              await markCurrentVideoCommented(page, config, state, {
                reason: commentResult.sent ? 'main-comment-after-like' : 'main-comment-already-visible',
                title: target.title,
                url: identity.url,
                commentText: mainCommentText
              });
            }
          }
        } catch (commentError) {
          if (praiseReservation?.isNew && commentError.mainCommentSubmissionAttempted !== true) {
            const released = releaseUniquePraiseReservation(
              praiseReservation.bvid,
              praiseReservation.text,
              config
            );
            const requiresUserAction = commentError instanceof LoginRequiredError
              || commentError instanceof PauseAutomationError;
            const attempts = requiresUserAction
              ? (state.autoCommentRetryCounts.get(identity.url) || 0)
              : (state.autoCommentRetryCounts.get(identity.url) || 0) + 1;
            if (!requiresUserAction) state.autoCommentRetryCounts.set(identity.url, attempts);
            if (!requiresUserAction && attempts >= 2) state.autoCommentedUrls.add(identity.url);
            logger.info('赞美评论尚未提交，已安全释放预留文本', {
              bvid: praiseReservation.bvid,
              released,
              attempts,
              retry: requiresUserAction
                ? '人工处理完成后重试'
                : attempts < 2 ? '本轮再试一次' : '下次运行或重新访问时再试'
            });
          }
          if (commentError instanceof LoginRequiredError || commentError instanceof PauseAutomationError) throw commentError;
          logger.warn('点赞后主评论失败，本次继续扫描评论', commentError.message);
          await logger.saveScreenshot(page, config, 'main-comment-after-like-failed');
        }
      }

      if (!target.isTarget) {
        logger.info('当前视频不是目标视频，跳过并切换下一个 Codex 视频');
        setAutomationState(state, 'SWITCH_NEXT_VIDEO');
        await openNextTargetVideo(page, config);
        continue;
      }

      logger.info(`当前视频标题：${target.title}`);
      logger.info('当前视频是否为目标视频：是');
      logger.info(`命中视频关键词：${target.keyword}`);
      await scanCurrentVideo(page, context, identity, state, config);
    } catch (automationError) {
      if (automationError instanceof LoginRequiredError) {
        setAutomationState(state, 'WAIT_LOGIN');
        logger.warn(`${automationError.message}；脚本暂停自动操作，等待登录完成后继续。`);
        await waitForUserLogin(page, config);
        continue;
      }
      if (automationError instanceof PauseAutomationError) {
        setAutomationState(state, 'PAUSED');
        logger.error(`脚本暂停原因：${automationError.message}`);
        await logger.saveScreenshot(page, config, 'automation-paused');
        return;
      }
      logger.warn('当前轮次失败，3 秒后重试', automationError.message);
      await logger.saveScreenshot(page, config, 'round-failed');
      await sleep(3000);
    }
  }
}

module.exports = {
  visitedBvids,
  finishedBvids,
  extractBvidFromUrl,
  normalizeBvid,
  getCommentHistoryConfig,
  loadCommentHistory,
  saveCommentHistory,
  getRecentCommentRecord,
  isVideoCommentedRecently,
  markVideoCommented,
  createEmptyPraiseHistory,
  buildPraiseCandidates,
  choosePraiseFromHistory,
  getUniquePraiseComment,
  reservePraiseFromHistory,
  reserveUniquePraiseComment,
  releaseUniquePraiseReservation,
  markPraiseCommentPublished,
  markVideoVisited,
  markVideoFinished,
  isVideoVisited,
  isVideoFinished,
  getPageType,
  matchReplyRule,
  classifyReplyIntent,
  createCommentApiState,
  commentApiKey,
  flattenBilibiliReplies,
  parseBilibiliCommentApiResponse,
  cacheApiComments,
  loadSuccessfulReplyHistory,
  hasSuccessfullyRepliedComment,
  markSuccessfullyRepliedComment,
  attachBilibiliCommentResponseListener,
  clickByCenter,
  findTargetVideoCardOnCurrentPage,
  openTargetVideoFromCurrentPage,
  openTargetVideoFromSearch,
  findNextTargetVideoCandidate,
  openNextTargetVideo,
  getCurrentBvid,
  getCurrentOidFromPageOrApi,
  fetchCommentsByApi,
  startCommentApiPrefetch,
  triggerCommentApiLoading,
  detectCommentBottomText,
  skipUnrenderedQueueAtBottomIfNeeded,
  isCurrentVideoCommentScanFinished,
  finishCurrentVideoAndSwitchNext,
  getCurrentVideoTitle,
  isTargetVideo,
  findVideoLikeButton,
  isVideoLiked,
  autoLikeCurrentVideo,
  scrollToCommentArea,
  scrollToMainCommentEditorArea,
  findMainCommentInput,
  clickMainCommentPlaceholder,
  clickMainCommentByCoordinates,
  postTopLevelComment,
  findCommentContainer,
  scrollCommentContainer,
  findCommentItems,
  findVisibleCommentItems,
  findGenericVisibleComments,
  getDeepVisibleTextNodes,
  getCommentText,
  findReplyButtonForComment,
  moveCommentSearchViewport,
  locateCommentElementByApiComment,
  findCommentContainerFromTextHandle,
  findReplyButtonNearCommentText,
  findReplyInputAfterClick,
  ensureRealEditableFocused,
  typeReplyText,
  pasteReplyText,
  waitForSendButtonNearInput,
  sendReply,
  sendReplyByApi,
  handleAutoReply,
  handleApiMatchedComment,
  prioritizeVisibleMatchedComment,
  processMatchedCommentQueue,
  LoginRequiredError,
  pageHasLoginDialog,
  pageNeedsLogin,
  waitForUserLogin,
  runBilibiliAutomation
};
