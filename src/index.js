'use strict';

const { chromium, firefox } = require('playwright');
const baseConfig = require('./config');
const logger = require('./logger');
const { runBilibiliAutomation, waitForUserLogin } = require('./bilibili');

async function main() {
  const cliBrowser = process.argv[2];
  const config = {
    ...baseConfig,
    browser: cliBrowser === 'chromium' || cliBrowser === 'firefox'
      ? cliBrowser
      : baseConfig.browser
  };
  const browserType = config.browser === 'firefox' ? firefox : chromium;
  logger.configure(config);

  logger.info(`BilibiliAutoReply v${config.version} - 自动找视频 + 评论扫完自动切换版`);
  logger.info(`浏览器启动：${config.browser}`);
  logger.info(`登录状态目录：${config.userDataDir}`);

  const context = await browserType.launchPersistentContext(config.userDataDir, {
    headless: config.headless,
    viewport: null,
    locale: 'zh-CN',
    args: config.browser === 'chromium' ? ['--start-maximized'] : []
  });

  // B 站新版评论区使用封闭 Shadow DOM。必须在页面组件创建前改为 open，
  // 否则评论明明可见，Playwright 仍无法读取或定位其中的回复按钮。
  await context.addInitScript(() => {
    if (window.__codexBiliOpenShadowInstalled) return;
    const originalAttachShadow = Element.prototype.attachShadow;
    Object.defineProperty(Element.prototype, 'attachShadow', {
      configurable: true,
      writable: true,
      value(init = {}) {
        return originalAttachShadow.call(this, { ...init, mode: 'open' });
      }
    });
    window.__codexBiliOpenShadowInstalled = true;
  });
  logger.info('已启用新版评论区 Shadow DOM 读取支持');

  const page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(5000);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.warn(`收到 ${signal}，正在安全退出……`);
    await context.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  let startNavigationAttempts = 0;
  while (!page.isClosed()) {
    try {
      startNavigationAttempts += 1;
      await page.goto(config.startUrl, {
        waitUntil: startNavigationAttempts === 1 ? 'domcontentloaded' : 'commit',
        timeout: 30_000
      });
      break;
    } catch (navigationError) {
      logger.warn('B 站首页加载失败，10 秒后自动重试', {
        attempts: startNavigationAttempts,
        reason: navigationError.message
      });
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
  }
  if (page.isClosed()) throw new Error('浏览器页面已关闭，无法启动自动化');
  logger.info('浏览器已打开。首次运行请手动登录 B 站；脚本不会填写账号或处理验证码。');
  await waitForUserLogin(page, config);

  const monitoredPages = new WeakSet();
  const automationTasks = new Set();
  const closeUnwantedPopup = async (popupPage) => {
    await popupPage.waitForURL((url) => url.toString() !== 'about:blank', { timeout: 5000 }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (popupPage.isClosed()) return true;
    const popupUrl = popupPage.url();
    if (/^https?:\/\/(?:manga|show|mall)\.bilibili\.com\//i.test(popupUrl)) {
      logger.warn('检测到误开的漫画/会员购标签页，已自动关闭', popupUrl);
      await popupPage.close().catch(() => {});
      return true;
    }
    return false;
  };
  const monitorPage = (targetPage, isNewPage = false) => {
    if (!targetPage || targetPage.isClosed() || monitoredPages.has(targetPage)) return;
    monitoredPages.add(targetPage);
    targetPage.setDefaultTimeout(5000);
    logger.info(isNewPage ? '检测到新标签页，已自动接管' : '开始监听标签页', targetPage.url());

    const task = runBilibiliAutomation(targetPage, context, config)
      .catch((automationError) => {
        if (!targetPage.isClosed()) {
          logger.error('标签页自动化异常停止', automationError.stack || automationError.message || automationError);
        }
      });
    automationTasks.add(task);
    void task.finally(() => automationTasks.delete(task));
  };

  context.on('page', (newPage) => {
    void closeUnwantedPopup(newPage).then((closed) => {
      if (!closed) monitorPage(newPage, true);
    });
  });
  for (const existingPage of context.pages()) {
    if (existingPage === page) monitorPage(existingPage);
    else {
      void closeUnwantedPopup(existingPage).then((closed) => {
        if (!closed) monitorPage(existingPage);
      });
    }
  }

  // 保持主进程存活；每个新标签页都会启动自己的监听任务。
  await new Promise((resolve) => context.once('close', resolve));
}

main().catch((fatalError) => {
  logger.error('程序已停止', fatalError.stack || fatalError.message || fatalError);
  process.exitCode = 1;
});
