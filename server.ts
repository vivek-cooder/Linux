import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  addAllowedEmail,
  evaluateGateAccess,
  removeAllowedEmail,
  requireWorkstationAuth,
  setLockdownMode,
  type AuthenticatedRequest,
} from './server/authGate.ts';
import {
  closeChrome,
  closeChromeTab,
  getChromeConsoleLogs,
  getChromeScreenshot,
  getChromeScreenshotBase64,
  getChromeStatus,
  launchChrome,
  navigateChrome,
  openNewChromeTab,
  performChromeAction,
  saveChromeCaptureToWorkspace,
  subscribeChromeFrames,
  switchChromeTab,
} from './server/chromeManager.ts';
import {
  deleteWorkspacePath,
  ensureCloudHome,
  getJobLogs,
  getLinuxSystemStats,
  jobEvents,
  listSavedScripts,
  listScriptJobs,
  listWorkspaceFiles,
  readWorkspaceFile,
  runShellCommand,
  startScriptJob,
  stopScriptJob,
  writeWorkspaceFile,
  type LogLine,
  type ScriptJobInfo,
} from './server/linuxManager.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

async function startServer(): Promise<void> {
  ensureCloudHome();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '25mb' }));

  // Public health probe
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, service: 'NimbusLinux Cloud Workstation' });
  });

  // Verify gated access & return user + gate state
  app.get('/api/auth/session', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    const user = req.workstationUser!;
    const gate = evaluateGateAccess(user.email);
    res.json({
      user,
      gate: {
        ownerEmail: gate.config.ownerEmail,
        allowedEmails: Array.from(new Set([...gate.envAllowlist, ...gate.config.allowedEmails])),
        lockdownMode: gate.config.lockdownMode,
        updatedAt: gate.config.updatedAt,
        appUrl: process.env.APP_URL || `${req.protocol}://${req.get('host')}`,
      },
    });
  });

  // Access Gate management (owner-gated mutations)
  app.post('/api/gate/allow', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      const updated = addAllowedEmail(req.workstationUser!.email, email);
      res.json({ gate: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update allowlist.' });
    }
  });

  app.delete('/api/gate/allow', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const email = typeof req.body?.email === 'string' ? req.body.email : '';
      const updated = removeAllowedEmail(req.workstationUser!.email, email);
      res.json({ gate: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to remove email.' });
    }
  });

  app.post('/api/gate/lockdown', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const locked = Boolean(req.body?.lockdownMode);
      const updated = setLockdownMode(req.workstationUser!.email, locked);
      res.json({ gate: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to toggle lockdown mode.' });
    }
  });

  // Linux system telemetry
  app.get('/api/system/stats', requireWorkstationAuth, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const stats = getLinuxSystemStats();
      const chrome = await getChromeStatus();
      res.json({ stats, chrome });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Telemetry error' });
    }
  });

  // Sandboxed Linux file manager
  app.get('/api/files', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const dir = typeof req.query.dir === 'string' ? req.query.dir : '';
      const entries = listWorkspaceFiles(dir);
      res.json({ dir, entries });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to list files.' });
    }
  });

  app.get('/api/files/read', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!filePath) {
        res.status(400).json({ error: 'File path is required.' });
        return;
      }
      const file = readWorkspaceFile(filePath);
      res.json({ file });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to read file.' });
    }
  });

  app.post('/api/files/write', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const filePath = typeof req.body?.path === 'string' ? req.body.path : '';
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const encoding = req.body?.encoding === 'base64' ? 'base64' : 'utf8';
      if (!filePath) {
        res.status(400).json({ error: 'Target file path is required.' });
        return;
      }
      const entry = writeWorkspaceFile(filePath, content, encoding);
      res.json({ entry });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to write file.' });
    }
  });

  app.delete('/api/files', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const filePath = typeof req.body?.path === 'string' ? req.body.path : '';
      if (!filePath) {
        res.status(400).json({ error: 'File path is required.' });
        return;
      }
      deleteWorkspacePath(filePath);
      res.json({ deleted: filePath });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete file.' });
    }
  });

  // Interactive Linux terminal
  app.post('/api/terminal/exec', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const command = typeof req.body?.command === 'string' ? req.body.command : '';
      const cwd = typeof req.body?.cwd === 'string' ? req.body.cwd : '.';
      const result = await runShellCommand(command, cwd);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Command execution failed.' });
    }
  });

  // Saved scripts & background script runner
  app.get('/api/scripts', requireWorkstationAuth, (_req: AuthenticatedRequest, res: Response) => {
    try {
      res.json({ scripts: listSavedScripts() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to list scripts.' });
    }
  });

  app.post('/api/scripts/save', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const name = typeof req.body?.name === 'string' ? path.basename(req.body.name.trim()) : '';
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      if (!name || !/^[a-zA-Z0-9._-]+$/.test(name)) {
        res.status(400).json({ error: 'Script filename must use letters, numbers, dots, dashes, or underscores.' });
        return;
      }
      const entry = writeWorkspaceFile(path.join('scripts', name), content, 'utf8');
      res.json({ entry });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save script.' });
    }
  });

  app.delete('/api/scripts/:name', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const name = path.basename(String(req.params.name || ''));
      if (!name) {
        res.status(400).json({ error: 'Script name is required.' });
        return;
      }
      deleteWorkspacePath(path.join('scripts', name));
      res.json({ deleted: name });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to delete script.' });
    }
  });

  app.get('/api/jobs', requireWorkstationAuth, (_req: AuthenticatedRequest, res: Response) => {
    res.json({ jobs: listScriptJobs() });
  });

  app.post('/api/jobs/start', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const scriptName = typeof req.body?.scriptName === 'string' ? req.body.scriptName : '';
      if (!scriptName) {
        res.status(400).json({ error: 'scriptName is required.' });
        return;
      }
      const job = startScriptJob(scriptName);
      res.json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to start script job.' });
    }
  });

  app.post('/api/jobs/:id/stop', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    try {
      const job = stopScriptJob(String(req.params.id || ''));
      res.json({ job });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to stop job.' });
    }
  });

  app.get('/api/jobs/:id/logs', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    const jobId = String(req.params.id || '');
    res.json({ logs: getJobLogs(jobId) });
  });

  // Live SSE stream for background script logs & status updates
  app.get('/api/jobs/stream', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const onLog = (entry: LogLine) => {
      res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
    };

    const onStatus = (job: ScriptJobInfo) => {
      res.write(`event: status\ndata: ${JSON.stringify(job)}\n\n`);
    };

    const heartbeat = setInterval(() => {
      res.write(': keepalive\n\n');
    }, 15_000);

    jobEvents.on('log', onLog);
    jobEvents.on('status', onStatus);

    req.on('close', () => {
      clearInterval(heartbeat);
      jobEvents.off('log', onLog);
      jobEvents.off('status', onStatus);
      res.end();
    });
  });

  // Chrome Remote Browser Control
  app.get('/api/chrome/status', requireWorkstationAuth, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      res.json({ chrome: await getChromeStatus() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Chrome status error.' });
    }
  });

  app.post('/api/chrome/launch', requireWorkstationAuth, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      await launchChrome(false);
      const chrome = await getChromeStatus();
      const frameBase64 = await getChromeScreenshotBase64(64).catch(() => undefined);
      res.json({ chrome, frameBase64 });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to launch Chrome.' });
    }
  });

  app.post('/api/chrome/close', requireWorkstationAuth, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      await closeChrome();
      res.json({ chrome: await getChromeStatus() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to close Chrome.' });
    }
  });

  app.post('/api/chrome/navigate', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const url = typeof req.body?.url === 'string' ? req.body.url : '';
      await navigateChrome(url);
      const chrome = await getChromeStatus();
      const frameBase64 = await getChromeScreenshotBase64(68).catch(() => undefined);
      res.json({ chrome, frameBase64 });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Navigation failed.' });
    }
  });

  app.post('/api/chrome/action', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const actionType = req.body?.type;
      const validTypes = new Set(['back', 'forward', 'reload', 'click', 'type', 'key', 'scroll']);
      if (typeof actionType !== 'string' || !validTypes.has(actionType)) {
        res.status(400).json({ error: 'Invalid browser action.' });
        return;
      }
      await performChromeAction({
        type: actionType as 'back' | 'forward' | 'reload' | 'click' | 'type' | 'key' | 'scroll',
        x: req.body?.x,
        y: req.body?.y,
        text: req.body?.text,
        key: req.body?.key,
        pressEnter: Boolean(req.body?.pressEnter),
        deltaX: req.body?.deltaX,
        deltaY: req.body?.deltaY,
      });
      const chrome = await getChromeStatus();
      const frameBase64 = await getChromeScreenshotBase64(68).catch(() => undefined);
      res.json({ chrome, frameBase64 });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Browser action failed.' });
    }
  });

  app.post('/api/chrome/tabs', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const url = typeof req.body?.url === 'string' && req.body.url.trim() ? req.body.url : undefined;
      const tab = await openNewChromeTab(url);
      const chrome = await getChromeStatus();
      const frameBase64 = await getChromeScreenshotBase64(68).catch(() => undefined);
      res.json({ tab, chrome, frameBase64 });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to open tab.' });
    }
  });

  app.post('/api/chrome/tabs/switch', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const tabId = typeof req.body?.tabId === 'string' ? req.body.tabId : '';
      switchChromeTab(tabId);
      const chrome = await getChromeStatus();
      const frameBase64 = await getChromeScreenshotBase64(68).catch(() => undefined);
      res.json({ chrome, frameBase64 });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to switch tab.' });
    }
  });

  app.delete('/api/chrome/tabs/:id', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      await closeChromeTab(String(req.params.id || ''));
      const chrome = await getChromeStatus();
      const frameBase64 = await getChromeScreenshotBase64(68).catch(() => undefined);
      res.json({ chrome, frameBase64 });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to close tab.' });
    }
  });

  app.get('/api/chrome/screenshot', requireWorkstationAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const quality = Number(req.query.q) || 75;
      const buffer = await getChromeScreenshot(quality);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Screenshot failed.' });
    }
  });

  app.post('/api/chrome/capture', requireWorkstationAuth, async (_req: AuthenticatedRequest, res: Response) => {
    try {
      const capture = await saveChromeCaptureToWorkspace();
      res.json({ capture });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Capture failed.' });
    }
  });

  app.get('/api/chrome/stream', requireWorkstationAuth, (req: AuthenticatedRequest, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const unsubscribe = subscribeChromeFrames((b64) => {
      if (closed || res.writableEnded || res.writableLength > 512 * 1024) {
        return;
      }
      res.write(`event: frame\ndata: ${b64}\n\n`);
    });

    const heartbeat = setInterval(() => {
      if (!closed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 15_000);

    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    });
  });

  app.get('/api/chrome/console', requireWorkstationAuth, (_req: AuthenticatedRequest, res: Response) => {
    res.json({ logs: getChromeConsoleLogs() });
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  app.use((err: unknown, req: Request, res: Response, next: (err?: unknown) => void) => {
    if (req.path.startsWith('/api')) {
      const msg = err instanceof Error ? err.message : 'Internal server error.';
      if (!res.headersSent) {
        res.status(500).json({ error: msg });
      }
      return;
    }
    next(err);
  });

  // Vite dev middleware or production static assets
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output missing. Run npm run build.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`NimbusLinux Cloud Workstation listening on http://localhost:${PORT} (0.0.0.0:${PORT})`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
