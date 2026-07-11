'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const { classifyReplyIntent } = require('../src/bilibili');

const cases = [
  ['我不会安装，求安装包', true, '怎么安装'],
  ['我是不会安装吗？我是没有电吗啊', false, ''],
  ['可帮忙安装，有需要找我', false, ''],
  ['谁能帮忙安装一下？', true, '怎么安装'],
  ['这个视频一直卡，怎么解决？', false, ''],
  ['手机号验证一直卡，怎么解决？', true, '电话号码'],
  ['没有手机号验证', false, ''],
  ['没有手机号验证，应该怎么办？', true, '电话号码'],
  ['手机号验证就卡住了绝大多数人', false, ''],
  ['很多人都卡在手机号验证这一步', false, ''],
  ['英文得要魔法才能换到中文 1.单独打开codex登录 2.在设置里改成中文 3.重启codex就行了', false, ''],
  ['ui是英文怎么办，下了个clash verge但不会用，不知道怎么订阅，求教啊', false, ''],
  ['不知为何，我卡在手机验证就退出了，然后接入api key就打不开了', false, ''],
  ['用API连接登录，不需要手机号', false, ''],
  ['API登录还需要手机号吗？', true, '电话号码'],
  ['兄弟们用API密钥不需要手机号，刚成功', false, ''],
  ['第一个是因为需要手机号么 我刚刚学了一个方法 可以跳过', false, ''],
  ['手机验证两个一次咯，求配合，不过包退，已经给四五个接了，可以加扣，2966240743', false, ''],
  ['你可以试试，我第一次登陆的时候不需要手机号，我是第二次登录的时候，跳的验证，然后这样过的', false, ''],
  ['向评论区求证一下，请问真的现在不需要手机号验证了吗', false, ''],
  ['登codex要手机号吗，为啥我从来没弹过', false, ''],
  ['为什么我的是plus，还是要手机验证', true, '电话号码'],
  ['本来不用验证手机，现在退出再登管我要手机验证了，我上哪弄去', true, '电话号码'],
  ['我开plus后就不用手机验证了', false, ''],
  ['手机号验证解决方法：充个plus会员直接搞定', false, ''],
  ['接手机号验证我已经解决了，买了个手机号', false, ''],
  ['codex登录需要境外支付和手机号验证，但是太贵了没必要', false, ''],
  ['为啥我的电话号码不能接受验证码', true, '电话号码'],
  ['谷歌账号注册手机号没法发短信验证怎么办', false, ''],
  ['我可以提供接码服务', false, ''],
  ['会员怎么充，银行卡一直失败', true, '会员开通'],
  ['这个游戏怎么冲排名？', false, ''],
  ['可以代充会员，需要的找我', false, ''],
  ['微软商店装不上Codex APP，有懂的朋友指点下吗？', true, '怎么安装'],
  ['终于不会装错steam了吗', false, ''],
  ['检查结果：Cursor 下载失败，下一步需要你批准联网安装', false, ''],
  ['Codex的环境安装：前期必备：注册需要国外手机号验证，满足上述条件后开始安装', false, ''],
  ['我的问题解决了，插件可以下载，但不用魔法可能会安装失败', false, ''],
  ['为什么我配置完以后，安装插件显示安装失败', true, '怎么安装'],
  ['百度网盘学习资料转存老出错误，下载不了', true, '怎么安装'],
  ['烧了2元把黑马记账app跑出来了，大多数时间都在处理下载失败', false, ''],
  ['老师，git现在下载不了了吗', false, ''],
  ['怎么下载，我插件库找不到', true, '怎么安装'],
  ['需要手机号的可以看看这个链接https://example.com，我就是在这里买的，有质保', false, ''],
  ['为什么打开这个网站https://openai.com/codex/后没有Codex，怎么下载啊', true, '怎么安装'],
  ['新手最容易卡在安装配置，建了个Codex交流小群，欢迎大家来交流', false, ''],
  ['下载Codex之后没有默认权限，让它下载GitHub内容时部署失败，是为什么', false, ''],
  ['我通过cc Switch配置模型后绕过手机验证的，为什么插件没有解锁', false, '']
];

for (const [message, shouldReply, ruleName] of cases) {
  test(message, () => {
    const decision = classifyReplyIntent(message, config);
    assert.equal(decision.shouldReply, shouldReply);
    assert.equal(decision.match?.ruleName || '', ruleName);
  });
}

test('回复链接保持不变', () => {
  assert.equal(config.replyRules[0].replyText, 'Codex会员代充 https://pay.ldxp.cn/shop/OFY1MQGG');
  assert.equal(config.replyRules[1].replyText, '通过网盘分享的文件：Codex+Claude2.zip个文件链接: https://pan.baidu.com/s/1J5I68PJJ5DgqwbdnzXFQFQ?pwd=xvnh 提取码: xvnh');
  assert.equal(config.replyRules[2].replyText, '接码网站: https://pay.ldxp.cn/shop/OFY1MQGG');
});

test('业务回复保持定向，点赞后启用独立赞美评论', () => {
  assert.equal(config.autoLike, true);
  assert.equal(config.autoCommentAfterLike.enabled, true);
  assert.equal(config.autoCommentAfterLike.praise.enabled, true);
  assert.equal(config.commentHistory.enabled, false);
  assert.equal(config.autoSend, true);
  assert.equal(config.apiReplyFallback.enabled, true);
  assert.equal(config.apiReplyFallback.afterLocateAttempts, 8);
  assert.equal(config.successfulReplyHistory.enabled, true);
});

test('成功回复历史支持跨进程按评论 ID 去重', () => {
  const { hasSuccessfullyRepliedComment, markSuccessfullyRepliedComment } = require('../src/bilibili');
  assert.equal(typeof hasSuccessfullyRepliedComment, 'function');
  assert.equal(typeof markSuccessfullyRepliedComment, 'function');
});

test('点赞后的赞美评论按视频保持稳定且不同视频不重复', () => {
  const {
    createEmptyPraiseHistory,
    buildPraiseCandidates,
    choosePraiseFromHistory,
    reservePraiseFromHistory,
    releaseUniquePraiseReservation,
    markPraiseCommentPublished
  } = require('../src/bilibili');
  const history = createEmptyPraiseHistory();
  const first = choosePraiseFromHistory('BV1TEST00001', config, history);
  const firstAgain = choosePraiseFromHistory('BV1TEST00001', config, history);
  const second = choosePraiseFromHistory('BV1TEST00002', config, history);
  assert.equal(firstAgain, first);
  assert.notEqual(second, first);
  assert.ok(buildPraiseCandidates(config).length >= 1000);
  assert.ok(!first.includes('pan.baidu.com'));
  const existingReservation = reservePraiseFromHistory('BV1TEST00001', config, history);
  const newReservation = reservePraiseFromHistory('BV1TEST00003', config, history);
  assert.equal(existingReservation.isNew, false);
  assert.equal(newReservation.isNew, true);
  assert.notEqual(newReservation.text, first);
  assert.equal(typeof releaseUniquePraiseReservation, 'function');
  assert.equal(typeof markPraiseCommentPublished, 'function');
});
