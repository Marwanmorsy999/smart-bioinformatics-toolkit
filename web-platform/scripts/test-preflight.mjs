import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const MINIMUM_NODE_VERSION = [22, 5, 0];

export function parseNodeVersion(version) {
  if (typeof version !== "string") return null;
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) return null;
  return match.slice(1, 4).map(Number);
}

export function supportsRequiredNode(version) {
  const parsed = parseNodeVersion(version);
  if (!parsed) return false;
  for (let index = 0; index < MINIMUM_NODE_VERSION.length; index += 1) {
    if (parsed[index] > MINIMUM_NODE_VERSION[index]) return true;
    if (parsed[index] < MINIMUM_NODE_VERSION[index]) return false;
  }
  return !String(version).includes("-");
}

export async function verifyChromium({ loadPlaywright = () => import("playwright"), checkExecutable = (path) => access(path, constants.F_OK) } = {}) {
  let chromium;
  try {
    ({ chromium } = await loadPlaywright());
  } catch (error) {
    throw new Error(
      `Playwright is not installed (${error?.code || error?.name || "import failed"}). Run npm ci, then npx playwright install chromium.`
    );
  }
  const executable = chromium.executablePath();
  try {
    await checkExecutable(executable);
  } catch {
    throw new Error(
      `Playwright Chromium is missing at ${executable}. Run npx playwright install chromium. On Linux CI, use npx playwright install --with-deps chromium.`
    );
  }
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
  } catch (error) {
    const detail = String(error?.message || error).split("\n")[0].slice(0, 300);
    throw new Error(
      `Playwright Chromium could not launch (${detail}). Run npx playwright install chromium. On Linux CI, use npx playwright install --with-deps chromium.`
    );
  } finally {
    await browser?.close().catch(() => {});
  }
}

export async function runPreflight({ browser = false, nodeVersion = process.versions.node } = {}) {
  if (!supportsRequiredNode(nodeVersion)) {
    throw new Error(
      `Unsupported Node.js version ${nodeVersion}. Required: Node.js >= 22.5.0. Install Node.js 22.5.0 or newer, then rerun the command.`
    );
  }
  if (browser) await verifyChromium();
  return true;
}

async function main() {
  const browser = process.argv.includes("--browser");
  try {
    await runPreflight({ browser });
    console.log(`Test preflight PASS: Node.js ${process.versions.node}${browser ? ", Playwright Chromium launches successfully" : ""}.`);
  } catch (error) {
    console.error(`Test preflight FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}
const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) await main();
