'use strict';

const path = require('node:path');

// 只把明确求助者视为潜在回复对象；这些短语表示评论者是在提供服务，必须排除。
const offerHelpKeywords = [
  '可帮忙安装', '可以帮忙安装', '我帮忙安装', '我可以帮', '我能帮', '我来帮',
  '帮你安装', '代安装', '提供安装', '安装服务', '需要安装找我', '有需要找我', '需要的找我',
  '可代充', '可以代充', '提供代充', '代充服务', '会员代充接单',
  '可接码', '可以接码', '提供接码', '接码服务', '有号码', '出号码', '需要号码找我',
  '包退', '可以加扣', '加扣',
  '可以看看这个链接', '我就是在这里买的', '有质保', '只要三块钱',
  '建了个', '交流小群', '欢迎大家来', '欢迎交流', '加群',
  '我已经解决', '已经解决了', '解决方法：', '解决方法是', '终于不会', '刚成功',
  '问题解决了', '问题已解决', '已经搞定', '搞定了',
  '已经跑出来', '跑出来了', '最终跑出来', '大多数时间都在处理',
  '已绕过手机验证', '已经绕过手机验证', '绕过手机验证的',
  '下载 Codex 之后', '下载Codex之后', '默认权限', '自动权限', '部署失败', 'GitHub',
  '前期必备', '满足上述条件', '方法如下', '步骤如下', '教程如下', '安装教程：', '环境安装：',
  '检查结果：', '下一步需要你批准', '我已定位到', '注意认准我这个账号'
];

const demandIntentKeywords = [
  '怎么', '如何', '怎样', '为什么', '为啥', '咋办', '咋弄', '哪里', '哪儿', '在哪', '上哪弄', '哪弄去', '有没有', '有吗', '求', '求助', '请问',
  '谁能', '能不能', '可以吗', '我需要', '急需', '需要帮助', '需要安装', '需要安装包',
  '需要手机号', '需要手机号码', '需要验证手机号码', '需要国外手机号', '想要', '想问',
  '我不会', '不会安装', '不了', '不能', '无法', '失败', '异常', '报错', '卡住', '卡在',
  '收不到', '没有手机号', '没有外国手机号', '没有国外手机号', '没有美区电话', '没有美国电话',
  '找不到', '进不去', '怎么解决', '如何解决', '求解决', '蹲个解决', '解决不了', '指点',
  '有安装包吗', '有安装教程吗', '会员代充靠谱吗', '怎么办'
];

// 这类短句虽然包含“没有/卡住”等字样，但实际是在陈述现象，不是在请求帮助。
const nonDemandExactTexts = [
  '没有手机号验证',
  '用API连接登录，不需要手机号',
  'API登录不需要手机号',
  '用API登录不需要手机号'
];

const nonDemandStatementKeywords = [
  '卡住了绝大多数人', '卡住了大多数人', '绝大多数人都卡', '大多数人都卡',
  '很多人都卡在手机号验证', '不少人都卡在手机号验证',
  '接入api key就打不开', 'api key就打不开',
  '学了一个方法 可以跳过', '学了一个方法可以跳过',
  '我是第二次登录的时候，跳的验证，然后这样过的',
  '我是第二次登陆的时候，跳的验证，然后这样过的',
  '用api密钥不需要手机号', '用api key不需要手机号',
  'api密钥不需要手机号', 'api key不需要手机号',
  '真的现在不需要手机号验证了吗', '现在不需要手机号验证了吗',
  '为啥我从来没弹过', '为什么我从来没弹过'
];

const membershipMismatchKeywords = [
  'clash', '梯子订阅', '节点订阅', '代理订阅', '机场订阅'
];

// 只处理 Codex/OpenAI 使用过程中需要的号码；其他平台的注册验证不属于本业务。
const phoneVerificationMismatchKeywords = [
  '谷歌账号', '谷歌账户', 'google账号', 'google账户',
  '微信账号', '微信注册', 'qq账号', 'QQ账号', '淘宝账号', '抖音账号'
];

module.exports = {
  version: '1.5.6',
  browser: 'chromium', // chromium | firefox
  headless: false,
  userDataDir: path.resolve(__dirname, '..', 'user-data'),
  startUrl: 'https://www.bilibili.com/',

  autoOpenVideo: {
    enabled: true,
    scanCurrentPageFirst: true,
    searchWhenNotFound: true,
    openByRealClick: true,
    retryIntervalMs: 10_000
  },

  search: {
    keywords: ['Codex', 'OpenAI Codex', 'ChatGPT Codex'],
    urlTemplate: 'https://search.bilibili.com/all?keyword={keyword}',
    maxPages: 3
  },

  autoSwitchVideo: {
    enabled: true,
    preferRelatedVideos: true,
    preferSearchResults: true,
    delayAfterFinishMs: 2000,
    maxVideosPerRun: 100
  },

  finishDetect: {
    enabled: true,
    noNewCommentRoundsLimit: 8,
    noNewApiCommentRoundsLimit: 8,
    bottomTextKeywords: ['没有更多评论', '已经到底了', '暂无更多', '到底了'],
    // 已确认的需求评论不能因为页面未渲染而提前丢弃，最终交给精确 ID 兜底。
    skipUnrenderedQueueAtBottom: false,
    maxPendingQueueAtBottomRounds: 3,
    minLocateAttemptsBeforeSkipAtBottom: 6,
    switchAfterFinishDelayMs: 2000
  },
  minScanDurationBeforeFinishMs: 15_000,

  videoKeywords: [
    'Codex',
    'OpenAI Codex',
    'ChatGPT Codex',
    'AI 编程',
    '编程助手'
  ],

  // 视频标题命中这些关键词时，自动点击视频主操作栏的“点赞”。
  autoLike: true,
  autoLikeKeywords: [
    'Codex'
  ],

  // 视频点赞后，先在视频评论区发布一条主评论，再继续向下扫描评论。
  autoCommentAfterLike: {
    enabled: true,
    skipIfVisible: true,
    // 保留原链接文本，但点赞后的主评论改用不重复的赞美语，不发布这段链接。
    commentText: '通过网盘分享的文件：Codex+Claude2.zip个文件链接: https://pan.baidu.com/s/1J5I68PJJ5DgqwbdnzXFQFQ?pwd=xvnh 提取码: xvnh',
    praise: {
      enabled: true,
      historyFile: path.resolve(__dirname, '..', 'praise-comment-history.json'),
      openers: [
        '这期视频讲得特别清楚', '这个视频做得很用心', '这期内容真的很有质量', '作者这次讲得很扎实',
        '这套讲解对新手太友好了', '这期分享很有含金量', '这个选题讲得很到位', '作者的讲解节奏很舒服',
        '这期教程整理得很细致', '这个视频的信息密度很高'
      ],
      details: [
        '思路和操作步骤都交代得很明白', '复杂的内容被拆解得很好理解', '从原理到实操的衔接非常自然',
        '重点突出而且没有多余废话', '很多容易踩坑的地方都提醒到了', '看完能直接跟着动手实践',
        '内容安排循序渐进很容易吸收', '关键步骤讲得细而且很实用', '对第一次接触的人帮助很大',
        '既有完整流程也照顾到了细节'
      ],
      closers: [
        '感谢作者认真整理和分享！', '值得收藏后反复学习！', '这样的优质内容应该被更多人看到！',
        '感谢作者把经验讲得这么透彻！', '期待作者继续更新更多实用内容！', '看得出作者准备得非常充分！',
        '对想入门的人来说太有帮助了！', '这种干货教程真的很难得！', '给作者的认真制作点赞！',
        '学到了很多，感谢分享！'
      ]
    }
  },

  // 已经评论过的视频会写入本地历史，避免短时间内重复点进去评论。
  commentHistory: {
    // 视频级历史会因回复过一个人而跳过其他新需求，持续监控模式下关闭。
    enabled: false,
    skipWithinDays: 5,
    file: path.resolve(__dirname, '..', 'comment-history.json')
  },

  // 记录脚本实际观察到的每条评论以及“回复/跳过”的判定原因，便于持续优化关键词。
  commentObservation: {
    enabled: true,
    file: path.resolve(__dirname, '..', 'comment-observations.jsonl'),
    maxBytes: 20 * 1024 * 1024
  },

  // 按评论 ID 持久记录已经成功发送的业务回复，进程重启后也不重复发链接。
  successfulReplyHistory: {
    enabled: true,
    file: path.resolve(__dirname, '..', 'successful-reply-history.json'),
    maxEntries: 20_000
  },

  replySafety: {
    requireDemandIntent: true,
    demandIntentKeywords,
    excludeOfferKeywords: offerHelpKeywords,
    excludeExactTexts: nonDemandExactTexts,
    excludeStatementKeywords: nonDemandStatementKeywords
  },


  // 按顺序匹配；命中后使用该规则自己的回复内容。
  replyRules: [
    {
      name: '会员开通',
      keywords: ['怎么开通会员', '充不了会员', '会员怎么开通', '会员怎么充值', '怎么冲', '怎么充', '有没有会员代充', '怎么充值', '怎么开通', '绑银行卡', '银行卡支付失败', '支付卡异常', '订阅卡住', '订阅失败', '怎么订阅', '会员充值失败', '会员开通不了', '无法开通会员', '无法充值会员', '会员续费怎么操作', '怎么续费会员', '会员代充靠谱吗', '平台代充会员', '微信充值会员', '支付宝充会员', '银行卡充会员', '支付渠道异常', '订阅扣费失败', '自动订阅怎么开', '手动订阅流程', '会员充值入口在哪', '会员开通入口找不到', '充值金额怎么选', '订阅订单卡住', '银行卡绑定不了', '绑卡失败无法充会员', '怎么购买会员套餐', '会员套餐怎么订阅', '代充会员流程', '充值一直加载', '开通会员提示异常'],
      requireAnyKeywords: ['会员', '订阅', '充值', '续费', '套餐', '代充', '支付', '绑卡', '银行卡', '扣费'],
      excludeKeywords: [...offerHelpKeywords, ...membershipMismatchKeywords],
      intentKeywords: demandIntentKeywords,
      requireDemandIntent: true,
      replyText: 'Codex会员代充 https://pay.ldxp.cn/shop/OFY1MQGG'
    },
    {
      name: '怎么安装',
      keywords: ['怎么安装', '帮忙安装', '有安装包吗', '不会安装', '求安装包', '有安装教程吗', '怎么下载', '怎么下载安装包', '安装失败', '安装报错', '装不上', '不会装', '卡在安装', '下载不了', '下载失败', '找不到安装包'],
      // “下载失败”本身太宽泛，必须同时出现与本业务直接相关的对象。
      requireAnyKeywords: ['Codex', 'Claude', '安装', '安装包', '插件', '插件库', '网盘', '学习资料', '教程文档'],
      excludeKeywords: offerHelpKeywords,
      intentKeywords: demandIntentKeywords,
      requireDemandIntent: true,
      replyText: '通过网盘分享的文件：Codex+Claude2.zip个文件链接: https://pan.baidu.com/s/1J5I68PJJ5DgqwbdnzXFQFQ?pwd=xvnh 提取码: xvnh'
    },
    {
      name: '电话号码',
      keywords: ['验证怎么', '手机号怎么解决', '手机登录怎么办', '没有手机号', '手机号验证', '手机号码怎么', '解决验证', '手机验证怎么', '一直卡', '手机验证', '需要验证手机号码', '怎么解决需要国外手机号问题', '怎么解决验证码问题', '手机号验证怎么过', '怎么过验证码', '过验证码', '不能接受验证码', '不能接收验证码', '接收不到验证码', '卡手机', '卡验证', '卡在电话', '收不到验证码', '验证码收不到', '验证码错误', '验证码过期', '手机号无法验证', '验证失败', '没有美区电话怎么办', '手机号收不到验证码', '号码验证不了', '验证环节卡住', '手机号绑定失败', '要手机号', '短信验证码延迟', '要外国手机', '无可用手机号验证', '更换手机号验证', '验证流程卡顿', '没有美国电话怎么办', '发送验证码失败', '获取验证码异常', '手机号无法使用', '仅支持海外手机号', '境外号码校验失败', '验证页面卡住', '手机号校验卡住', '没有外国手机号', '没有外国的手机号'],
      requireAnyKeywords: ['手机', '手机号', '电话', '号码', '验证', '验证码', '接码', '国外号', '外国号', '美国电话', '境外号码'],
      excludeKeywords: [...offerHelpKeywords, ...phoneVerificationMismatchKeywords],
      intentKeywords: demandIntentKeywords,
      requireDemandIntent: true,
      replyText: '接码网站: https://pay.ldxp.cn/shop/OFY1MQGG'
    }
  ],

  autoSend: true,

  scrollIntervalMs: 250,
  scrollDistancePx: 1800,
  scrollRecovery: {
    enabled: true,
    upwardDistancePx: 360,
    waitMs: 220
  },
  replyCooldownMs: 5000,
  maxRepliesPerMinute: 5,
  maxContinuousReplyFailures: 10,

  apiPageSize: 20,
  maxApiPages: 10,
  apiRequestTimeoutMs: 8000,
  apiPrefetchIntervalMs: 180,
  apiLoadWaitMs: 500,
  maxApiRoundsWithoutGrowth: 10,
  commentLocateAttempts: 8,
  commentLocateAttemptsPerQueueRound: 2,
  commentLocateWaitMs: 250,
  commentSearchUpMultiplier: 2,
  commentExpandPassesPerLocate: 1,
  commentExpandWaitMs: 250,
  commentLocateMaxDeferrals: 2,
  visibleQueueCandidateLimit: 60,
  maxQueueItemsPerRound: 2,

  // 页面无法渲染已由接口精确识别的目标评论时，按 oid/rpid 定向回复，避免漏掉真实需求。
  apiReplyFallback: {
    enabled: true,
    afterLocateAttempts: 8
  },

  commentLoadWaitMs: 500,
  debug: true,
  screenshotOnError: true,
  debugDir: path.resolve(__dirname, '..', 'debug')
};
