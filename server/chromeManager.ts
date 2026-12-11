import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser, type CDPSession, type KeyInput, type Page } from 'puppeteer';
import { CLOUD_HOME, ensureCloudHome, resolveWorkspacePath } from './linuxManager.ts';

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
let launchInFlight: Promise<void> | null = null;
const tabs: ManagedTab[] = [];
let activeTabId: string | null = null;
let tabCounter = 0;
let consoleSeq = 0;
const consoleLogs: ChromeConsoleEntry[] = [];

type FrameListener = (base64: string) => void;
const frameSubscribers = new Set<FrameListener>();
let screencastSession: CDPSession | null = null;
let screencastPage: Page | null = null;
let screencastSyncQueue: Promise<void> = Promise.resolve();
let lastScreencastEmitAt = 0;

async function stopActiveScreencast(): Promise<void> {
  const session = screencastSession;
  screencastSession = null;
  screencastPage = null;
  if (session) {
    await session.send('Page.stopScreencast').catch(() => {});
    await session.detach().catch(() => {});
  }
}

function queueScreencastSync(): Promise<void> {
  screencastSyncQueue = screencastSyncQueue
    .then(async () => {
      if (frameSubscribers.size === 0 || !browser || !browser.connected || tabs.length === 0) {
        await stopActiveScreencast();
        return;
      }
      const active = tabs.find((t) => t.id === activeTabId) || tabs[0];
      const targetPage = active?.page;
      if (!targetPage || targetPage.isClosed()) {
        await stopActiveScreencast();
        return;
      }
      if (screencastSession && screencastPage === targetPage) {
        return;
      }
      await stopActiveScreencast();
      try {
        const cdp = await targetPage.createCDPSession();
        if (frameSubscribers.size === 0 || targetPage.isClosed()) {
          await cdp.detach().catch(() => {});
          return;
        }
        screencastSession = cdp;
        screencastPage = targetPage;

        cdp.on('Page.screencastFrame', (ev) => {
          void cdp.send('Page.screencastFrameAck', { sessionId: ev.sessionId }).catch(() => {});
          const now = Date.now();
          if (now - lastScreencastEmitAt < 105) {
            return;
          }
          lastScreencastEmitAt = now;
          lastScreenshotBuffer = Buffer.from(ev.data, 'base64');
          lastScreenshotAt = now;
          for (const listener of frameSubscribers) {
            try {
              listener(ev.data);
            } catch {
              // Ignore disconnected subscriber
            }
          }
        });

        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 58,
          maxWidth: VIEWPORT.width,
          maxHeight: VIEWPORT.height,
          everyNthFrame: 2,
        });
      } catch {
        await stopActiveScreencast();
      }
    })
    .catch(() => {});
  return screencastSyncQueue;
}

export function subscribeChromeFrames(listener: FrameListener): () => void {
  frameSubscribers.add(listener);
  void queueScreencastSync();

  if (lastScreenshotBuffer) {
    try {
      listener(lastScreenshotBuffer.toString('base64'));
    } catch {
      // Ignore
    }
  } else if (browser && browser.connected && tabs.length > 0) {
    void getChromeScreenshotBase64(60)
      .then((b64) => {
        if (frameSubscribers.has(listener)) {
          listener(b64);
        }
      })
      .catch(() => {});
  }

  return () => {
    frameSubscribers.delete(listener);
    if (frameSubscribers.size === 0) {
      void queueScreencastSync();
    }
  };
}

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

export const DEFAULT_SEARCH_HOME = 'https://duckduckgo.com';

function looksLikeHostOrDomain(input: string): boolean {
  if (/\s/.test(input)) return false;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/.*)?$/i.test(input)) {
    return true;
  }
  const hostPart = input.split('/')[0].split('?')[0].split('#')[0];
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/i.test(hostPart);
}

export function validateBrowserUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Enter a search query or URL.');
  }

  let normalized: string;
  if (/^https?:\/\//i.test(trimmed)) {
    normalized = trimmed;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new Error('Only http:// and https:// URLs are permitted.');
  } else if (looksLikeHostOrDomain(trimmed)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(trimmed);
    normalized = `${isLocal ? 'http' : 'https'}://${trimmed}`;
  } else {
    normalized = `${DEFAULT_SEARCH_HOME}/?q=${encodeURIComponent(trimmed)}`;
  }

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

async function configurePageDefaults(page: Page): Promise<void> {
  await page.setViewport(VIEWPORT);
  const rawUa = await page.browser().userAgent().catch(() => '');
  const cleanUa = (
    rawUa ||
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  ).replace(/HeadlessChrome\//g, 'Chrome/');
  const versionMatch = cleanUa.match(/Chrome\/((\d+)\.\d+\.\d+\.\d+)/);
  const fullVersion = versionMatch?.[1] || '131.0.0.0';
  const majorVersion = versionMatch?.[2] || '131';

  await page.setUserAgent({
    userAgent: cleanUa,
    platform: 'Linux x86_64',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: majorVersion },
        { brand: 'Google Chrome', version: majorVersion },
        { brand: 'Not;A=Brand', version: '24' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: fullVersion },
        { brand: 'Google Chrome', version: fullVersion },
        { brand: 'Not;A=Brand', version: '24.0.0.0' },
      ],
      platform: 'Linux',
      platformVersion: '6.1.0',
      architecture: 'x86',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  });
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-US,en;q=0.9',
  });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'language', { get: () => 'en-US' });
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    const win = window as unknown as { chrome?: Record<string, unknown> };
    if (!win.chrome) {
      win.chrome = { runtime: {} };
    }
  });
  attachPageListeners(page);
}

async function navigateWithFallback(page: Page, safeUrl: string): Promise<void> {
  const tryGoto = async (target: string, timeoutMs = 14_000): Promise<{ ok: boolean; errMsg?: string }> => {
    try {
      await page.goto(target, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      if (page.url().startsWith('chrome-error://')) {
        return { ok: false, errMsg: 'Site could not be reached.' };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes('timeout') && !page.url().startsWith('chrome-error://')) {
        pushConsole('warning', `Page load exceeded ${Math.round(timeoutMs / 1000)}s for ${target}; displaying current frame.`);
        return { ok: true };
      }
      return { ok: false, errMsg: msg };
    }
  };

  const primary = await tryGoto(safeUrl, 14_000);
  if (primary.ok) return;

  const parsed = new URL(safeUrl);
  const host = parsed.hostname.toLowerCase();
  if (host === 'duckduckgo.com' || host === 'www.duckduckgo.com') {
    const query = parsed.searchParams.get('q');
    const liteUrl = query
      ? `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`
      : 'https://lite.duckduckgo.com/lite/';
    pushConsole('warning', `Primary DuckDuckGo unreachable (${primary.errMsg}); trying DuckDuckGo Lite...`);
    const liteRes = await tryGoto(liteUrl, 12_000);
    if (liteRes.ok) return;

    const bingUrl = query
      ? `https://www.bing.com/search?q=${encodeURIComponent(query)}`
      : 'https://www.bing.com';
    pushConsole('warning', `DuckDuckGo Lite unreachable (${liteRes.errMsg}); falling back to Bing...`);
    const bingRes = await tryGoto(bingUrl, 12_000);
    if (bingRes.ok) return;
  }

  throw new Error(primary.errMsg || `Failed to load ${safeUrl}`);
}

async function createManagedTab(initialUrl?: string): Promise<ManagedTab> {
  if (!browser) {
    throw new Error('Browser is not running.');
  }
  const page = await browser.newPage();
  await configurePageDefaults(page);

  const id = `tab_${++tabCounter}`;
  const tab: ManagedTab = { id, page };
  tabs.push(tab);
  activeTabId = id;

  if (initialUrl) {
    const safeUrl = validateBrowserUrl(initialUrl);
    await navigateWithFallback(page, safeUrl).catch((err) => {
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

export async function launchChrome(openDefaultHome = false): Promise<void> {
  if (browser && browser.connected && tabs.length > 0) {
    return;
  }

  if (launchInFlight) {
    await launchInFlight;
    return;
  }

  launchInFlight = (async () => {
    try {
      if (!browser || !browser.connected) {
        ensureCloudHome();
        const profileDir = path.join(CLOUD_HOME, '.chrome-profile');
        fs.mkdirSync(profileDir, { recursive: true });
        for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
          const lockPath = path.join(profileDir, lockName);
          try {
            fs.rmSync(lockPath, { force: true });
          } catch {
            // Ignore lock cleanup errors
          }
        }

        const executablePath = await ensureChromeInstalled();
        let launched: Browser;
        try {
          launched = await puppeteer.launch({
            headless: true,
            executablePath,
            userDataDir: profileDir,
            timeout: 30_000,
            protocolTimeout: 45_000,
            args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-gpu',
              '--no-first-run',
              '--disable-extensions',
              '--mute-audio',
              '--lang=en-US',
              '--window-size=1280,800',
              '--disable-blink-features=AutomationControlled',
              '--disable-features=DnsOverHttps',
              '--disk-cache-size=33554432',
              '--disable-breakpad',
              '--js-flags=--max-old-space-size=256',
            ],
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('shared libraries') || msg.includes('libnss3') || msg.includes('libgbm')) {
            throw new Error(
              'Chrome requires Linux Chromium libraries. On Render, deploy using the Dockerfile (runtime: docker) instead of native Node.'
            );
          }
          throw err;
        }

        browser = launched;
        tabs.length = 0;
        activeTabId = null;

        browser.on('disconnected', () => {
          browser = null;
          tabs.length = 0;
          activeTabId = null;
          lastScreenshotBuffer = null;
          lastScreenshotAt = 0;
          void stopActiveScreencast();
          pushConsole('system', 'Chrome browser process disconnected.');
        });
      }

      if (tabs.length === 0) {
        const existingPages = await browser.pages();
        for (const p of existingPages) {
          await configurePageDefaults(p);
          const id = `tab_${++tabCounter}`;
          tabs.push({ id, page: p });
        }

        if (tabs.length === 0) {
          await createManagedTab(openDefaultHome ? DEFAULT_SEARCH_HOME : undefined);
        } else {
          activeTabId = tabs[0].id;
          if (openDefaultHome) {
            await tabs[0].page
              .goto(DEFAULT_SEARCH_HOME, { waitUntil: 'domcontentloaded', timeout: 15_000 })
              .catch((err) => {
                pushConsole(
                  'warning',
                  `DuckDuckGo load warning: ${err instanceof Error ? err.message : String(err)}`
                );
              });
          } else {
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
                    <p>Search DuckDuckGo or enter any website URL in the address bar above.</p>
                  </div>
                </body>
              </html>
            `);
          }
        }
      }
      pushConsole('system', 'Chrome browser launched on Linux container (1280x800).');
      void queueScreencastSync();
    } finally {
      launchInFlight = null;
    }
  })();

  await launchInFlight;
}

export async function closeChrome(): Promise<void> {
  if (launchInFlight) {
    await launchInFlight.catch(() => {});
  }
  await stopActiveScreencast();
  if (browser) {
    await browser.close().catch(() => {});
    browser = null;
    tabs.length = 0;
    activeTabId = null;
    lastScreenshotBuffer = null;
    lastScreenshotAt = 0;
    pushConsole('system', 'Chrome browser closed.');
  }
}

async function ensureActivePage(): Promise<Page> {
  await launchChrome();
  let found = tabs.find((t) => t.id === activeTabId) || tabs[0];
  if (!found && browser && browser.connected) {
    found = await createManagedTab();
  }
  if (!found) {
    throw new Error('Unable to initialize a Chrome tab.');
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

  const tabInfos = await Promise.all(
    tabs.map(async (t) => {
      let title = 'Untitled';
      let url = 'about:blank';
      try {
        url = t.page.url() || 'about:blank';
        let titleTimer: ReturnType<typeof setTimeout> | undefined;
        title =
          (await Promise.race([
            t.page.title(),
            new Promise<string>((resolve) => {
              titleTimer = setTimeout(() => resolve('Loading...'), 1000);
            }),
          ]).finally(() => {
            if (titleTimer) clearTimeout(titleTimer);
          })) || 'Untitled';
      } catch {
        // Page might be mid-navigation
      }
      return {
        id: t.id,
        title,
        url,
        active: t.id === activeTabId,
      };
    })
  );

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

let opQueue: Promise<unknown> = Promise.resolve();
let activeMutatingOps = 0;
let lastScreenshotBuffer: Buffer | null = null;
let lastScreenshotAt = 0;
let screenshotInFlight: Promise<Buffer> | null = null;

function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  activeMutatingOps += 1;
  const next = opQueue.then(task, task);
  opQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next.finally(() => {
    activeMutatingOps = Math.max(0, activeMutatingOps - 1);
  });
}

async function capturePageJpeg(page: Page, quality: number): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Screenshot timed out.')), 4500);
  });
  try {
    const raw = await Promise.race([
      page.screenshot({
        type: 'jpeg',
        quality: Math.max(30, Math.min(95, quality)),
      }),
      timeoutPromise,
    ]);
    const buf = Buffer.from(raw);
    lastScreenshotBuffer = buf;
    lastScreenshotAt = Date.now();
    return buf;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function navigateChrome(url: string): Promise<void> {
  const safeUrl = validateBrowserUrl(url);
  await runSerialized(async () => {
    const page = await ensureActivePage();
    await navigateWithFallback(page, safeUrl);
    await capturePageJpeg(page, 64).catch(() => {});
  });
}

export async function openNewChromeTab(url?: string): Promise<ChromeTabInfo> {
  return runSerialized(async () => {
    await launchChrome(false);
    const tab = await createManagedTab(url || DEFAULT_SEARCH_HOME);
    void queueScreencastSync();
    return {
      id: tab.id,
      title: (await tab.page.title().catch(() => 'DuckDuckGo')) || 'DuckDuckGo',
      url: tab.page.url(),
      active: true,
    };
  });
}

export function switchChromeTab(tabId: string): void {
  const found = tabs.find((t) => t.id === tabId);
  if (!found) {
    throw new Error('Tab not found.');
  }
  activeTabId = found.id;
  void queueScreencastSync();
}

export async function closeChromeTab(tabId: string): Promise<void> {
  await runSerialized(async () => {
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
    void queueScreencastSync();
  });
}

export async function performChromeAction(payload: {
  type: 'back' | 'forward' | 'reload' | 'click' | 'type' | 'key' | 'scroll';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  pressEnter?: boolean;
  deltaX?: number;
  deltaY?: number;
}): Promise<void> {
  await runSerialized(async () => {
    const page = await ensureActivePage();

    switch (payload.type) {
      case 'back':
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 12_000 }).catch(() => {});
        break;
      case 'forward':
        await page.goForward({ waitUntil: 'domcontentloaded', timeout: 12_000 }).catch(() => {});
        break;
      case 'reload':
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
        break;
      case 'click': {
        const x = Math.max(0, Math.min(VIEWPORT.width, Math.round(Number(payload.x) || 0)));
        const y = Math.max(0, Math.min(VIEWPORT.height, Math.round(Number(payload.y) || 0)));
        await page.mouse.click(x, y, { delay: 20 });
        await new Promise((r) => setTimeout(r, 45));
        break;
      }
      case 'type': {
        if (typeof payload.text === 'string' && payload.text.length > 0) {
          await page.keyboard.type(payload.text, { delay: 4 });
        }
        if (payload.pressEnter) {
          await page.keyboard.press('Enter');
        }
        await new Promise((r) => setTimeout(r, 45));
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
          await new Promise((r) => setTimeout(r, 45));
        }
        break;
      }
      case 'scroll': {
        if (typeof payload.x === 'number' && typeof payload.y === 'number') {
          const mx = Math.max(0, Math.min(VIEWPORT.width, Math.round(payload.x)));
          const my = Math.max(0, Math.min(VIEWPORT.height, Math.round(payload.y)));
          await page.mouse.move(mx, my);
        }
        const dx = Math.max(-4000, Math.min(4000, Number(payload.deltaX) || 0));
        const dy = Math.max(-4000, Math.min(4000, Number(payload.deltaY) || 0));
        await page.mouse.wheel({ deltaX: dx, deltaY: dy });
        await new Promise((r) => setTimeout(r, 35));
        break;
      }
    }

    if (!screencastSession || Date.now() - lastScreenshotAt > 250) {
      await capturePageJpeg(page, 64).catch(() => {});
    }
  });
}

export async function getChromeScreenshot(quality = 72): Promise<Buffer> {
  if (activeMutatingOps > 0) {
    if (lastScreenshotBuffer) {
      return lastScreenshotBuffer;
    }
    await opQueue.catch(() => {});
    if (lastScreenshotBuffer) {
      return lastScreenshotBuffer;
    }
  }
  if (screenshotInFlight) {
    return screenshotInFlight;
  }

  screenshotInFlight = (async () => {
    const page = await ensureActivePage();
    return capturePageJpeg(page, quality);
  })().finally(() => {
    screenshotInFlight = null;
  });

  return screenshotInFlight;
}

export async function getChromeScreenshotBase64(quality = 68): Promise<string> {
  if (lastScreenshotBuffer && Date.now() - lastScreenshotAt < 750) {
    return lastScreenshotBuffer.toString('base64');
  }
  if (lastScreenshotBuffer && activeMutatingOps === 0 && !screenshotInFlight) {
    const buf = await getChromeScreenshot(quality).catch(() => lastScreenshotBuffer!);
    return buf.toString('base64');
  }
  const buf = await getChromeScreenshot(quality);
  return buf.toString('base64');
}

export async function saveChromeCaptureToWorkspace(): Promise<{
  name: string;
  relativePath: string;
  size: number;
  base64: string;
}> {
  return runSerialized(async () => {
    ensureCloudHome();
    const page = await ensureActivePage();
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
  });
}

export function getChromeConsoleLogs(): ChromeConsoleEntry[] {
  return [...consoleLogs];
}
