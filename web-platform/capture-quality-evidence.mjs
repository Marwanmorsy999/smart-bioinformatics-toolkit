/**
 * Genuine Playwright evidence capture for the UI-quality workstream.
 *
 * Usage:
 *   node capture-quality-evidence.mjs before <baseUrl> <outDir>
 *   node capture-quality-evidence.mjs after  <baseUrl> <outDir>
 *
 * Screenshots are real browser captures (no mocks, no synthetic content).
 * The script writes metrics-<phase>.json and, once both phases exist, a
 * combined metrics.json with the before/after comparison.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [, , phaseArg, baseUrlArg, outDirArg] = process.argv;
const phase = phaseArg === 'after' ? 'after' : 'before';
if (!baseUrlArg || !outDirArg) {
  console.error('Usage: node capture-quality-evidence.mjs <before|after> <baseUrl> <outDir>');
  process.exit(2);
}

const baseUrl = baseUrlArg.replace(/\/$/, '');
const outDir = path.resolve(outDirArg);
fs.mkdirSync(outDir, { recursive: true });

const pagesToCapture = ['index.html', 'workbench.html', 'research-assistant.html', 'microbiome-studio.html'];
const viewports = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
];

function baseName(pageName) {
  return pageName.replace(/\.html$/i, '').replace(/[^a-zA-Z0-9_-]/g, '-');
}

function isLocalWorkerApi(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return false; }
  const h = u.hostname.toLowerCase();
  const local = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  return local && (u.pathname === '/api' || u.pathname.startsWith('/api/'));
}

async function collectMetrics(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const innerWidth = window.innerWidth;
    const scrollWidth = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0);
    const overflowXAmount = Math.max(0, scrollWidth - innerWidth, doc.scrollWidth - doc.clientWidth);
    const offendingElements = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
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
          text: (el.textContent || '').trim().slice(0, 80),
          rect: { left: rect.left, right: rect.right, width: rect.width },
          rightOverflow: Number(rightOverflow.toFixed(2)),
          leftOverflow: Number(leftOverflow.toFixed(2)),
        });
        if (offendingElements.length >= 40) break;
      }
    }
    const barValues = Array.from(document.querySelectorAll('span.bar-value')).map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        text: (el.textContent || '').trim().slice(0, 60),
        left: Number(rect.left.toFixed(2)),
        right: Number(rect.right.toFixed(2)),
        rightOverflow: Number(Math.max(0, rect.right - innerWidth).toFixed(2)),
      };
    });
    return {
      innerWidth,
      innerHeight: window.innerHeight,
      docScrollWidth: doc.scrollWidth,
      docClientWidth: doc.clientWidth,
      bodyScrollWidth: body ? body.scrollWidth : 0,
      scrollWidth,
      scrollHeight: Math.max(doc.scrollHeight, body ? body.scrollHeight : 0),
      overflowXAmount: Number(overflowXAmount.toFixed(2)),
      horizontalOverflow: overflowXAmount > 1,
      offendingElements,
      barValueCount: barValues.length,
      barValuesOverflowing: barValues.filter((b) => b.rightOverflow > 1),
      maxBarValueRightOverflow: barValues.length
        ? Number(Math.max(...barValues.map((b) => b.rightOverflow)).toFixed(2))
        : 0,
    };
  });
}

async function launchBrowser() {
  try {
    return { browser: await chromium.launch({ headless: true }), engine: 'playwright bundled chromium' };
  } catch (err) {
    const executablePath = process.env.CHROME_PATH || process.env.CHROMIUM_PATH;
    if (!executablePath) throw err;
    return {
      browser: await chromium.launch({ headless: true, executablePath }),
      engine: `external chromium at ${executablePath}`,
    };
  }
}

const { browser, engine } = await launchBrowser();
const results = [];

try {
  for (const pageName of pagesToCapture) {
    for (const vp of viewports) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: vp.isMobile,
        hasTouch: vp.hasTouch,
        deviceScaleFactor: vp.deviceScaleFactor,
      });
      context.setDefaultTimeout(30000);
      const page = await context.newPage();

      const consoleErrors = [];
      const pageErrors = [];
      const httpErrors = [];
      const requestFailures = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push({ text: msg.text(), location: msg.location() });
        }
      });
      page.on('pageerror', (error) => {
        pageErrors.push({ message: error.message, stack: error.stack || null });
      });
      page.on('response', (response) => {
        if (response.status() >= 400) {
          httpErrors.push({
            url: response.url(),
            status: response.status(),
            resourceType: response.request().resourceType(),
            isApi: isLocalWorkerApi(response.url()),
          });
        }
      });
      page.on('requestfailed', (request) => {
        requestFailures.push({
          url: request.url(),
          failure: request.failure()?.errorText || null,
          resourceType: request.resourceType(),
          isApi: isLocalWorkerApi(request.url()),
        });
      });

      const url = `${baseUrl}/${pageName}`;
      let mainStatus = null;
      let navigationError = null;
      try {
        const response = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
        mainStatus = response ? response.status() : null;
      } catch (e) {
        navigationError = e instanceof Error ? e.message : String(e);
      }
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      await page.evaluate(() => document.fonts.ready).catch(() => {});
      await page.waitForTimeout(800);

      const metrics = await collectMetrics(page).catch((e) => ({
        metricError: e instanceof Error ? e.message : String(e),
      }));
      const title = await page.title().catch(() => null);

      const screenshotFile = `${phase}-${baseName(pageName)}-${vp.name}-${vp.width}x${vp.height}.png`;
      const screenshotPath = path.join(outDir, screenshotFile);
      await page.screenshot({ path: screenshotPath, fullPage: false });
      const stat = fs.statSync(screenshotPath);

      results.push({
        pageName,
        url,
        viewport: vp.name,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
        isMobile: vp.isMobile,
        title,
        mainDocumentStatus: mainStatus,
        navigationError,
        screenshotFile,
        screenshotPath,
        screenshotBytes: stat.size,
        screenshotCreated: stat.isFile() && stat.size > 0,
        metrics,
        consoleErrors,
        consoleErrorCount: consoleErrors.length,
        pageErrors,
        pageErrorCount: pageErrors.length,
        httpErrors,
        requestFailures,
        apiErrorCount: httpErrors.filter((e) => e.isApi).length + requestFailures.filter((e) => e.isApi).length,
      });
      await context.close();
    }
  }
} finally {
  await browser.close();
}

const phaseReport = {
  phase,
  baseUrl,
  engine,
  generatedAt: new Date().toISOString(),
  screenshotCount: results.filter((r) => r.screenshotCreated).length,
  resultCount: results.length,
  horizontalOverflowCount: results.filter((r) => r.metrics?.horizontalOverflow).length,
  barValueOverflowCount: results.filter((r) => (r.metrics?.barValuesOverflowing?.length || 0) > 0).length,
  consoleErrorCount: results.reduce((n, r) => n + r.consoleErrorCount, 0),
  pageErrorCount: results.reduce((n, r) => n + r.pageErrorCount, 0),
  apiErrorCount: results.reduce((n, r) => n + r.apiErrorCount, 0),
  results,
};

fs.writeFileSync(path.join(outDir, `metrics-${phase}.json`), JSON.stringify(phaseReport, null, 2));

const beforePath = path.join(outDir, 'metrics-before.json');
const afterPath = path.join(outDir, 'metrics-after.json');
if (fs.existsSync(beforePath) && fs.existsSync(afterPath)) {
  const before = JSON.parse(fs.readFileSync(beforePath, 'utf8'));
  const after = JSON.parse(fs.readFileSync(afterPath, 'utf8'));
  const pick = (report, pageName, viewport) => report.results.find(
    (r) => r.pageName === pageName && r.viewport === viewport,
  );
  const comparison = pagesToCapture.flatMap((pageName) => viewports.map((vp) => {
    const b = pick(before, pageName, vp.name);
    const a = pick(after, pageName, vp.name);
    return {
      pageName,
      viewport: vp.name,
      beforeScreenshot: b?.screenshotFile ?? null,
      afterScreenshot: a?.screenshotFile ?? null,
      beforeOverflowXAmount: b?.metrics?.overflowXAmount ?? null,
      afterOverflowXAmount: a?.metrics?.overflowXAmount ?? null,
      beforeMaxBarValueRightOverflow: b?.metrics?.maxBarValueRightOverflow ?? null,
      afterMaxBarValueRightOverflow: a?.metrics?.maxBarValueRightOverflow ?? null,
      beforeBarValuesOverflowing: b?.metrics?.barValuesOverflowing?.length ?? null,
      afterBarValuesOverflowing: a?.metrics?.barValuesOverflowing?.length ?? null,
    };
  }));
  fs.writeFileSync(path.join(outDir, 'metrics.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    note: 'Genuine Playwright screenshots. "before" = deployed staging; "after" = locally served modified web-platform/public. API 401/404 responses are expected for the static server and are recorded but not treated as app defects.',
    beforeBaseUrl: before.baseUrl,
    afterBaseUrl: after.baseUrl,
    engine,
    pages: pagesToCapture,
    viewports,
    before: {
      generatedAt: before.generatedAt,
      screenshotCount: before.screenshotCount,
      horizontalOverflowCount: before.horizontalOverflowCount,
      barValueOverflowCount: before.barValueOverflowCount,
      consoleErrorCount: before.consoleErrorCount,
      pageErrorCount: before.pageErrorCount,
    },
    after: {
      generatedAt: after.generatedAt,
      screenshotCount: after.screenshotCount,
      horizontalOverflowCount: after.horizontalOverflowCount,
      barValueOverflowCount: after.barValueOverflowCount,
      consoleErrorCount: after.consoleErrorCount,
      pageErrorCount: after.pageErrorCount,
      apiErrorCount: after.apiErrorCount,
    },
    comparison,
    results: { before: before.results, after: after.results },
  }, null, 2));
}

console.log(JSON.stringify({
  phase,
  engine,
  outDir,
  screenshotCount: phaseReport.screenshotCount,
  horizontalOverflowCount: phaseReport.horizontalOverflowCount,
  barValueOverflowCount: phaseReport.barValueOverflowCount,
  consoleErrorCount: phaseReport.consoleErrorCount,
  pageErrorCount: phaseReport.pageErrorCount,
  apiErrorCount: phaseReport.apiErrorCount,
  screenshots: results.map((r) => r.screenshotPath),
}, null, 2));
