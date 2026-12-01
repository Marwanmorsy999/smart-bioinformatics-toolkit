import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = __dirname;
const baseUrl = (process.env.BASE_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');

const pageNames = [
  'index.html',
  'workbench.html',
  'research-assistant.html',
  'microbiome-studio.html',
  'phylo.html',
  'protein.html',
  '16s.html',
];

const viewports = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
];

const evidenceDir = fs.mkdtempSync(path.join(projectRoot, 'evidence-playwright-'));

function isLocalHost(hostname) {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0' || h.endsWith('.localhost');
}

function isLocalWorkerApi(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return false; }
  if (!isLocalHost(u.hostname)) return false;
  return u.pathname === '/api' || u.pathname.startsWith('/api/');
}

function isBrowserResourceError(msg) {
  return msg.type === 'error' && /^Failed to load resource/i.test(msg.text || '');
}

function isLocalWorkerApi404Console(msg) {
  if (msg.type !== 'error') return false;
  if (!/Failed to load resource/i.test(msg.text || '')) return false;
  if (!/404|Not Found/i.test(msg.text || '')) return false;
  const url = msg.location?.url || '';
  return isLocalWorkerApi(url);
}

function safeBaseName(pageName) {
  return pageName.replace(/\.html$/i, '').replace(/[^a-zA-Z0-9_-]/g, '-');
}

async function collectOverflowMetrics(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const innerWidth = window.innerWidth;
    const innerHeight = window.innerHeight;
    const docScrollWidth = doc.scrollWidth;
    const docClientWidth = doc.clientWidth;
    const bodyScrollWidth = body ? body.scrollWidth : 0;
    const bodyClientWidth = body ? body.clientWidth : 0;
    const scrollWidth = Math.max(docScrollWidth, bodyScrollWidth);
    const scrollHeight = Math.max(doc.scrollHeight, body ? body.scrollHeight : 0);
    const overflowXAmount = Math.max(0, scrollWidth - innerWidth, docScrollWidth - docClientWidth);
    const horizontalOverflow = scrollWidth > innerWidth + 1 || docScrollWidth > docClientWidth + 1;
    const offendingElements = [];
    const elements = Array.from(document.querySelectorAll('body *'));
    for (const el of elements) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') continue;
      const rightOverflow = rect.right - innerWidth;
      const leftOverflow = -rect.left;
      if (rightOverflow > 1 || leftOverflow > 1) {
        offendingElements.push({
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          className: typeof el.className === 'string' ? el.className.slice(0, 160) : null,
          rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
          rightOverflow,
          leftOverflow,
        });
        if (offendingElements.length >= 25) break;
      }
    }
    return {
      innerWidth,
      innerHeight,
      docScrollWidth,
      docClientWidth,
      bodyScrollWidth,
      bodyClientWidth,
      scrollWidth,
      scrollHeight,
      overflowXAmount,
      horizontalOverflow,
      offendingElements,
    };
  });
}

const browser = await chromium.launch({ headless: true });
const results = [];

try {
  for (const pageName of pageNames) {
    for (const viewport of viewports) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        isMobile: viewport.isMobile,
        hasTouch: viewport.hasTouch,
        deviceScaleFactor: viewport.deviceScaleFactor,
      });
      context.setDefaultTimeout(30000);
      const page = await context.newPage();

      const consoleMessages = [];
      const pageErrors = [];
      const requestFailures = [];
      const httpErrors = [];
      const localWorkerApi404s = [];

      page.on('console', (msg) => {
        consoleMessages.push({ type: msg.type(), text: msg.text(), location: msg.location() });
      });
      page.on('pageerror', (error) => {
        pageErrors.push({ message: error.message, stack: error.stack || null });
      });
      page.on('requestfailed', (request) => {
        requestFailures.push({
          url: request.url(),
          method: request.method(),
          resourceType: request.resourceType(),
          failure: request.failure()?.errorText || null,
        });
      });
      page.on('response', (response) => {
        const status = response.status();
        if (status >= 400) {
          const rec = {
            url: response.url(),
            status,
            method: response.request().method(),
            resourceType: response.request().resourceType(),
          };
          httpErrors.push(rec);
          if (status === 404 && isLocalWorkerApi(response.url())) localWorkerApi404s.push(rec);
        }
      });

      const url = `${baseUrl}/${pageName}`;
      let mainDocumentStatus = null;
      let navigationError = null;
      try {
        const response = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
        mainDocumentStatus = response ? response.status() : null;
      } catch (e) {
        navigationError = e instanceof Error ? e.message : String(e);
      }

      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => document.fonts.ready).catch(() => {});
      await page.waitForTimeout(750);

      const overflow = await collectOverflowMetrics(page).catch((e) => ({ metricError: e instanceof Error ? e.message : String(e) }));
      const horizontalOverflow = Boolean(overflow.horizontalOverflow);
      const title = await page.title().catch(() => null);

      const screenshotName = `${safeBaseName(pageName)}-${viewport.name}-${viewport.width}x${viewport.height}.png`;
      const screenshotPath = path.resolve(evidenceDir, screenshotName);
      await page.screenshot({ path: screenshotPath, fullPage: false });
      const screenshotStat = fs.statSync(screenshotPath);

      const appCodeConsoleErrors = consoleMessages.filter((m) =>
        m.type === 'error' && !isBrowserResourceError(m) && !isLocalWorkerApi404Console(m)
      );
      const nonNoiseConsoleErrors = consoleMessages.filter((m) =>
        m.type === 'error' && !isLocalWorkerApi404Console(m)
      );
      const otherHttpErrors = httpErrors.filter((e) => !(e.status === 404 && isLocalWorkerApi(e.url)));

      const pass = !navigationError && mainDocumentStatus !== null && mainDocumentStatus < 400 &&
        !horizontalOverflow && appCodeConsoleErrors.length === 0 && pageErrors.length === 0;

      results.push({
        pageName,
        pageUrl: url,
        viewport: viewport.name,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        isMobile: viewport.isMobile,
        deviceScaleFactor: viewport.deviceScaleFactor,
        screenshotPath,
        screenshotBytes: screenshotStat.size,
        screenshotCreated: screenshotStat.isFile() && screenshotStat.size > 0,
        title,
        mainDocumentStatus,
        navigationError,
        horizontalOverflow,
        overflowXAmount: overflow.overflowXAmount ?? null,
        scrollWidth: overflow.scrollWidth ?? null,
        innerWidth: overflow.innerWidth ?? null,
        innerHeight: overflow.innerHeight ?? null,
        docScrollWidth: overflow.docScrollWidth ?? null,
        docClientWidth: overflow.docClientWidth ?? null,
        bodyScrollWidth: overflow.bodyScrollWidth ?? null,
        bodyClientWidth: overflow.bodyClientWidth ?? null,
        scrollHeight: overflow.scrollHeight ?? null,
        offendingElements: overflow.offendingElements ?? [],
        metricError: overflow.metricError ?? null,
        consoleMessages,
        consoleErrorCount: consoleMessages.filter((m) => m.type === 'error').length,
        appCodeConsoleErrors,
        nonNoiseConsoleErrors,
        pageErrors,
        requestFailures,
        httpErrors,
        otherHttpErrors,
        localWorkerApi404s,
        localWorkerApi404Count: localWorkerApi404s.length,
        pass,
      });

      await context.close();
    }
  }
} finally {
  await browser.close();
}

const localWorkerApi404s = results.flatMap((r) => r.localWorkerApi404s.map((e) => ({ pageName: r.pageName, viewport: r.viewport, ...e })));
const overallPass = results.every((r) => r.pass);
const report = {
  generatedAt: new Date().toISOString(),
  baseUrl,
  evidenceDir,
  pages: pageNames,
  viewports: viewports.map((v) => ({ name: v.name, width: v.width, height: v.height, isMobile: v.isMobile, deviceScaleFactor: v.deviceScaleFactor })),
  screenshotCount: results.filter((r) => r.screenshotCreated).length,
  resultCount: results.length,
  overallPass,
  horizontalOverflowCount: results.filter((r) => r.horizontalOverflow).length,
  appCodeConsoleErrorCount: results.reduce((n, r) => n + r.appCodeConsoleErrors.length, 0),
  pageErrorCount: results.reduce((n, r) => n + r.pageErrors.length, 0),
  localWorkerApi404Count: localWorkerApi404s.length,
  localWorkerApi404s,
  results,
};

const reportPath = path.join(evidenceDir, 'metrics.json');
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
console.log(JSON.stringify({
  evidenceDir,
  reportPath,
  overallPass,
  screenshotCount: report.screenshotCount,
  resultCount: report.resultCount,
  horizontalOverflowCount: report.horizontalOverflowCount,
  appCodeConsoleErrorCount: report.appCodeConsoleErrorCount,
  pageErrorCount: report.pageErrorCount,
  localWorkerApi404Count: report.localWorkerApi404Count,
  screenshots: results.map((r) => r.screenshotPath),
  results,
}, null, 2));

if (!overallPass) process.exitCode = 1;
