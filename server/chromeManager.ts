import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type KeyInput, type Page } from 'puppeteer';
import { ensureCloudHome, resolveWorkspacePath } from './linuxManager.ts';

export interface ChromeTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface ChromeConsoleEntry {
  id: number;
  timestamp: string;
  level: string;
  text: string;
}

interface ManagedTab {
  id: string;
  page: Page;
}

const VIEWPORT = { width: 1280, height: 800 };

let browser: Browser | null = null;
let launchingPromise: Promise<Browser> | null = null;
const tabs: ManagedTab[] = [];
let activeTabId: string | null = null;
let tabCounter = 0;
let consoleSeq = 0;
const consoleLogs: ChromeConsoleEntry[] = [];

function pushConsole(level: string, text: string): void {
  consoleLogs.push({
    id: ++consoleSeq,
    timestamp: new Date().toISOString(),
    level,
    text,
  });
  if (consoleLogs.length > 200) {
    consoleLogs.shift();
  }
}

export function validateBrowserUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('URL cannot be empty.');
  }
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host.startsWith('169.254.')
  ) {
    throw new Error('Access to cloud metadata addresses is blocked.');
  }

  return parsed.toString();
}

function attachPageListeners(page: Page): void {
  page.on('console', (msg) => {
    pushConsole(msg.type(), msg.text());
  });
  page.on('pageerror', (err) => {
    const message = err instanceof Error ? err.message : String(err);
    pushConsole('pageerror', message);
  });
}

async function createManagedTab(initialUrl?: string): Promise<ManagedTab> {
  if (!browser) {
    throw new Error('Browser is not running.');
  }
  const page = await browser.newPage();
  await page.setViewport(VIEWPORT);
  attachPageListeners(page);

  const id = `tab_${++tabCounter}`;
  const tab: ManagedTab = { id, page };
  tabs.push(tab);
  activeTabId = id;

  if (initialUrl) {
    const safeUrl = validateBrowserUrl(initialUrl);
    await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch((err) => {
      pushConsole('warning', `Navigation warning: ${err instanceof Error ? err.message : String(err)}`);
    });
  } else {
    await page.setContent(`
      <!doctype html>
      <html>
        <head>
          <title>NimbusLinux Chrome</title>
          <style>
            body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; }
            .card { max-width: 560px; padding: 36px; border-radius: 16px; background: #1e293b; border: 1px solid rgba(255,255,255,0.08); }
            h1 { margin: 0 0 10px; font-size: 24px; font-weight: 600; color: #f8fafc; }
            p { margin: 0; font-size: 15px; line-height: 1.6; color: #94a3b8; }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>Cloud Chrome Session Ready</h1>
            <p>Enter any website URL in the remote address bar above, or click and type directly inside this live Linux browser viewport.</p>
          </div>
        </body>
      </html>
    `);
  }

  return tab;
}

let installingPromise: Promise<void> | null = null;

function findBinaryInDir(dir: string, depth = 0): string | null {
  if (depth > 5 || !fs.existsSync(dir)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && (entry.name === 'chrome' || entry.name === 'chrome.exe')) {
      return full;
    }
    if (entry.isDirectory()) {
      const nested = findBinaryInDir(full, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

async function findExistingChrome(): Promise<string | null> {
  const envPath = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  try {
    const pptrPath = await Promise.resolve(puppeteer.executablePath());
    if (pptrPath && fs.existsSync(pptrPath)) {
      return pptrPath;
    }
  } catch {
    // Ignore if default cache path doesn't resolve
  }

  const cacheDirs = [
    process.env.PUPPETEER_CACHE_DIR,
    path.resolve(process.cwd(), '.cache', 'puppeteer'),
    path.join(os.homedir(), '.cache', 'puppeteer'),
    '/opt/render/.cache/puppeteer',
  ].filter((d): d is string => Boolean(d));

  for (const dir of cacheDirs) {
    const found = findBinaryInDir(dir);
    if (found) return found;
  }

  const systemPaths = [
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ];
  for (const bin of systemPaths) {
    if (fs.existsSync(bin)) {
      return bin;
    }
  }

  return null;
}

async function ensureChromeInstalled(): Promise<string> {
  const existing = await findExistingChrome();
  if (existing) return existing;

  if (!installingPromise) {
    const targetCache =
      process.env.PUPPETEER_CACHE_DIR || path.resolve(process.cwd(), '.cache', 'puppeteer');
    fs.mkdirSync(targetCache, { recursive: true });
    pushConsole('system', 'Chrome binary missing — downloading Chrome for Puppeteer...');

    installingPromise = new Promise<void>((resolve, reject) => {
      const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      const child = spawn(npxCmd, ['puppeteer', 'browsers', 'install', 'chrome'], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PUPPETEER_CACHE_DIR: targetCache,
        },
      });
      let errOut = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        errOut += chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Automatic Chrome install failed (exit ${code}): ${errOut.slice(-400)}`));
        }
      });
    }).finally(() => {
      installingPromise = null;
    });
  }

  await installingPromise;
  const installed = await findExistingChrome();
  if (!installed) {
    throw new Error(
      'Chrome could not be found after installation. Ensure Docker runtime or run "npx puppeteer browsers install chrome".'
    );
  }
  return installed;
}

export async function launchChrome(): Promise<void> {
  if (browser && browser.connected) {
    if (tabs.length === 0) {
      await createManagedTab();
    }
    return;
  }

  if (launchingPromise) {
    await launchingPromise;
    return;
  }

  launchingPromise = (async () => {
    const executablePath = await ensureChromeInstalled();
    return puppeteer.launch({
      headless: true,
      executablePath,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--window-size=1280,800',
      ],
    });
  })();

  try {
    browser = await launchingPromise;
    browser.on('disconnected', () => {
      browser = null;
      tabs.length = 0;
      activeTabId = null;
      pushConsole('system', 'Chrome browser process disconnected.');
    });

    const existingPages = await browser.pages();
    for (const p of existingPages) {
      await p.setViewport(VIEWPORT);
      attachPageListeners(p);
      const id = `tab_${++tabCounter}`;
      tabs.push({ id, page: p });
    }

    if (tabs.length === 0) {
      await createManagedTab();
    } else {
      activeTabId = tabs[0].id;
      await tabs[0].page.setContent(`
        <!doctype html>
        <html>
          <head>
            <title>NimbusLinux Chrome</title>
            <style>
              body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; }
              .card { max-width: 560px; padding: 36px; border-radius: 16px; background: #1e293b; border: 1px solid rgba(255,255,255,0.08); }
              h1 { margin: 0 0 10px; font-size: 24px; font-weight: 600; color: #f8fafc; }
              p { margin: 0; font-size: 15px; line-height: 1.6; color: #94a3b8; }
            </style>
          </head>
          <body>
            <div class="card">
              <h1>Cloud Chrome Session Ready</h1>
              <p>Enter any website URL in the remote address bar above, or click and type directly inside this live Linux browser viewport.</p>
            </div>
          </body>
        </html>
      `);
    }
    pushConsole('system', 'Chrome browser launched on Linux container (1280x800).');
  } finally {
    launchingPromise = null;
  }
}

export async function closeChrome(): Promise<void> {
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
    tabs.length = 0;
    activeTabId = null;
    pushConsole('system', 'Chrome browser closed.');
  }
}

function getActivePage(): Page {
  const found = tabs.find((t) => t.id === activeTabId) || tabs[0];
  if (!found) {
    throw new Error('No active Chrome tab. Launch Chrome first.');
  }
  activeTabId = found.id;
  return found.page;
}

export async function getChromeStatus(): Promise<{
  running: boolean;
  activeTabId: string | null;
  tabs: ChromeTabInfo[];
  currentUrl: string;
  title: string;
  viewport: { width: number; height: number };
  consoleCount: number;
}> {
  if (!browser || !browser.connected || tabs.length === 0) {
    return {
      running: false,
      activeTabId: null,
      tabs: [],
      currentUrl: '',
      title: '',
      viewport: VIEWPORT,
      consoleCount: consoleLogs.length,
    };
  }

  const tabInfos: ChromeTabInfo[] = [];
  for (const t of tabs) {
    let title = 'Untitled';
    let url = 'about:blank';
    try {
      title = (await t.page.title()) || 'Untitled';
      url = t.page.url() || 'about:blank';
    } catch {
      // Page might be mid-navigation
    }
    tabInfos.push({
      id: t.id,
      title,
      url,
      active: t.id === activeTabId,
    });
  }

  const activeInfo = tabInfos.find((t) => t.active) || tabInfos[0];
  return {
    running: true,
    activeTabId: activeInfo?.id ?? null,
    tabs: tabInfos,
    currentUrl: activeInfo?.url ?? '',
    title: activeInfo?.title ?? '',
    viewport: VIEWPORT,
    consoleCount: consoleLogs.length,
  };
}

export async function navigateChrome(url: string): Promise<void> {
  await launchChrome();
  const safeUrl = validateBrowserUrl(url);
  const page = getActivePage();
  await page.goto(safeUrl, { waitUntil: 'domcontentloaded', timeout: 25_000 });
}

export async function openNewChromeTab(url?: string): Promise<ChromeTabInfo> {
  await launchChrome();
  const tab = await createManagedTab(url);
  return {
    id: tab.id,
    title: (await tab.page.title().catch(() => 'New Tab')) || 'New Tab',
    url: tab.page.url(),
    active: true,
  };
}

export function switchChromeTab(tabId: string): void {
  const found = tabs.find((t) => t.id === tabId);
  if (!found) {
    throw new Error('Tab not found.');
  }
  activeTabId = found.id;
}

export async function closeChromeTab(tabId: string): Promise<void> {
  const index = tabs.findIndex((t) => t.id === tabId);
  if (index === -1) {
    throw new Error('Tab not found.');
  }
  const [removed] = tabs.splice(index, 1);
  await removed.page.close().catch(() => {});
  if (tabs.length === 0 && browser && browser.connected) {
    await createManagedTab();
  } else if (activeTabId === tabId) {
    activeTabId = tabs[Math.max(0, index - 1)]?.id ?? null;
  }
}

export async function performChromeAction(payload: {
  type: 'back' | 'forward' | 'reload' | 'click' | 'type' | 'key' | 'scroll';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaX?: number;
  deltaY?: number;
}): Promise<void> {
  await launchChrome();
  const page = getActivePage();

  switch (payload.type) {
    case 'back':
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
      break;
    case 'forward':
      await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
      break;
    case 'reload':
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      break;
    case 'click': {
      const x = Math.max(0, Math.min(VIEWPORT.width, Math.round(Number(payload.x) || 0)));
      const y = Math.max(0, Math.min(VIEWPORT.height, Math.round(Number(payload.y) || 0)));
      await page.mouse.click(x, y);
      break;
    }
    case 'type': {
      if (typeof payload.text === 'string' && payload.text.length > 0) {
        await page.keyboard.type(payload.text, { delay: 12 });
      }
      break;
    }
    case 'key': {
      const allowedKeys = new Set([
        'Enter',
        'Backspace',
        'Tab',
        'Escape',
        'Space',
        'ArrowUp',
        'ArrowDown',
        'ArrowLeft',
        'ArrowRight',
        'Delete',
      ]);
      if (payload.key && allowedKeys.has(payload.key)) {
        await page.keyboard.press(payload.key as KeyInput);
      }
      break;
    }
    case 'scroll': {
      const dx = Math.max(-2000, Math.min(2000, Number(payload.deltaX) || 0));
      const dy = Math.max(-2000, Math.min(2000, Number(payload.deltaY) || 0));
      await page.mouse.wheel({ deltaX: dx, deltaY: dy });
      break;
    }
  }
}

export async function getChromeScreenshot(quality = 75): Promise<Buffer> {
  await launchChrome();
  const page = getActivePage();
  const raw = await page.screenshot({
    type: 'jpeg',
    quality: Math.max(30, Math.min(95, quality)),
  });
  return Buffer.from(raw);
}

export async function saveChromeCaptureToWorkspace(): Promise<{
  name: string;
  relativePath: string;
  size: number;
  base64: string;
}> {
  ensureCloudHome();
  await launchChrome();
  const page = getActivePage();
  const pngRaw = await page.screenshot({ type: 'png', fullPage: false });
  const buffer = Buffer.from(pngRaw);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `chrome_capture_${stamp}.png`;
  const targetPath = resolveWorkspacePath(path.join('captures', fileName));
  fs.writeFileSync(targetPath, buffer);
  return {
    name: fileName,
    relativePath: `captures/${fileName}`,
    size: buffer.length,
    base64: buffer.toString('base64'),
  };
}

export function getChromeConsoleLogs(): ChromeConsoleEntry[] {
  return [...consoleLogs];
}
