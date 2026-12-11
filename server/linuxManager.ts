import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const CLOUD_HOME = path.resolve(process.cwd(), 'cloud_home');
const SCRIPTS_DIR = path.join(CLOUD_HOME, 'scripts');
const CAPTURES_DIR = path.join(CLOUD_HOME, 'captures');
const DOWNLOADS_DIR = path.join(CLOUD_HOME, 'downloads');
const DATA_DIR = path.join(CLOUD_HOME, 'data');

export interface ScriptJobInfo {
  id: string;
  scriptName: string;
  runtime: 'bash' | 'python3' | 'node';
  status: 'running' | 'stopped' | 'completed' | 'failed';
  pid: number | null;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
  lineCount: number;
}

export interface LogLine {
  id: number;
  jobId: string;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

interface InternalJob extends ScriptJobInfo {
  process: ChildProcess | null;
  logs: LogLine[];
}

export interface WorkspaceFileEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
}

const jobs = new Map<string, InternalJob>();
let logSequence = 0;
export const jobEvents = new EventEmitter();

export function ensureCloudHome(): void {
  for (const dir of [CLOUD_HOME, SCRIPTS_DIR, CAPTURES_DIR, DOWNLOADS_DIR, DATA_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const starterPy = path.join(SCRIPTS_DIR, 'monitor_service.py');
  if (!fs.existsSync(starterPy)) {
    fs.writeFileSync(
      starterPy,
      `#!/usr/bin/env python3
import datetime
import os
import platform
import time
import urllib.request

print("Starting NimbusLinux background monitor...")
print(f"Host: {platform.node()} | OS: {platform.system()} {platform.release()}")

URLS = [
    "https://example.com",
]

for cycle in range(1, 61):
    ts = datetime.datetime.now(datetime.timezone.utc).strftime("%H:%M:%S UTC")
    for url in URLS:
        try:
            start = time.monotonic()
            req = urllib.request.Request(url, headers={"User-Agent": "NimbusLinux-Monitor/1.0"})
            with urllib.request.urlopen(req, timeout=8) as resp:
                elapsed_ms = int((time.monotonic() - start) * 1000)
                print(f"[{ts}] cycle={cycle} target={url} status={resp.status} latency={elapsed_ms}ms")
        except Exception as exc:
            print(f"[{ts}] cycle={cycle} target={url} error={exc}")
    sys_load = os.getloadavg()[0]
    print(f"[{ts}] loadavg_1m={sys_load:.2f}")
    time.sleep(5)

print("Monitor cycle finished cleanly.")
`,
      'utf8'
    );
  }

  const starterSh = path.join(SCRIPTS_DIR, 'linux_diagnostics.sh');
  if (!fs.existsSync(starterSh)) {
    fs.writeFileSync(
      starterSh,
      `#!/usr/bin/env bash
set -euo pipefail

echo "=== Linux Environment Diagnostics ==="
uname -a
echo ""
echo "=== Distribution ==="
cat /etc/os-release | grep -E "PRETTY_NAME|VERSION" || true
echo ""
echo "=== Memory (MB) ==="
free -m || true
echo ""
echo "=== Workspace Disk ==="
df -h .
echo ""
echo "=== Available Runtimes ==="
command -v python3 node bash curl git || true
`,
      'utf8'
    );
  }
}

export function resolveWorkspacePath(relPath = ''): string {
  ensureCloudHome();
  const sanitized = String(relPath || '').replace(/^[/\\]+/, '');
  const resolved = path.resolve(CLOUD_HOME, sanitized);
  if (resolved !== CLOUD_HOME && !resolved.startsWith(CLOUD_HOME + path.sep)) {
    throw new Error('Access denied: path escapes the Linux workspace directory.');
  }
  return resolved;
}

export function listWorkspaceFiles(relDir = ''): WorkspaceFileEntry[] {
  const targetDir = resolveWorkspacePath(relDir);
  if (!fs.existsSync(targetDir)) {
    return [];
  }
  const stat = fs.statSync(targetDir);
  if (!stat.isDirectory()) {
    throw new Error('Target path is not a directory.');
  }

  const entries = fs.readdirSync(targetDir, { withFileTypes: true });
  return entries
    .map((entry) => {
      const fullPath = path.join(targetDir, entry.name);
      const entryStat = fs.statSync(fullPath);
      const relativePath = path.relative(CLOUD_HOME, fullPath).split(path.sep).join('/');
      return {
        name: entry.name,
        relativePath,
        isDirectory: entry.isDirectory(),
        size: entry.isDirectory() ? 0 : entryStat.size,
        modifiedAt: entryStat.mtime.toISOString(),
      };
    })
    .sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

export function readWorkspaceFile(relPath: string): {
  relativePath: string;
  contentBase64: string;
  textContent: string | null;
  size: number;
  isBinary: boolean;
} {
  const resolved = resolveWorkspacePath(relPath);
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    throw new Error('File not found.');
  }
  const buffer = fs.readFileSync(resolved);
  const ext = path.extname(resolved).toLowerCase();
  const isBinary = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.zip', '.tar', '.gz'].includes(ext);
  return {
    relativePath: path.relative(CLOUD_HOME, resolved).split(path.sep).join('/'),
    contentBase64: buffer.toString('base64'),
    textContent: isBinary ? null : buffer.toString('utf8'),
    size: buffer.length,
    isBinary,
  };
}

export function writeWorkspaceFile(
  relPath: string,
  content: string,
  encoding: 'utf8' | 'base64' = 'utf8'
): WorkspaceFileEntry {
  const resolved = resolveWorkspacePath(relPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const buffer = Buffer.from(content, encoding);
  fs.writeFileSync(resolved, buffer);
  const stat = fs.statSync(resolved);
  return {
    name: path.basename(resolved),
    relativePath: path.relative(CLOUD_HOME, resolved).split(path.sep).join('/'),
    isDirectory: false,
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
  };
}

export function deleteWorkspacePath(relPath: string): void {
  const resolved = resolveWorkspacePath(relPath);
  if (resolved === CLOUD_HOME) {
    throw new Error('Cannot delete the workspace root directory.');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error('Path does not exist.');
  }
  fs.rmSync(resolved, { recursive: true, force: false });
}

export function listSavedScripts(): Array<{
  name: string;
  relativePath: string;
  runtime: 'bash' | 'python3' | 'node';
  size: number;
  modifiedAt: string;
}> {
  ensureCloudHome();
  const files = listWorkspaceFiles('scripts');
  return files
    .filter((f) => !f.isDirectory)
    .map((f) => {
      const ext = path.extname(f.name).toLowerCase();
      const runtime: 'bash' | 'python3' | 'node' =
        ext === '.py' ? 'python3' : ext === '.js' || ext === '.mjs' ? 'node' : 'bash';
      return {
        name: f.name,
        relativePath: f.relativePath,
        runtime,
        size: f.size,
        modifiedAt: f.modifiedAt,
      };
    });
}

function appendJobLog(job: InternalJob, stream: 'stdout' | 'stderr' | 'system', chunkText: string): void {
  const lines = chunkText.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lines.length - 1 && line === '') continue;
    const entry: LogLine = {
      id: ++logSequence,
      jobId: job.id,
      timestamp: new Date().toISOString(),
      stream,
      text: line,
    };
    job.logs.push(entry);
    if (job.logs.length > 600) {
      job.logs.shift();
    }
    job.lineCount = job.logs.length;
    jobEvents.emit('log', entry);
  }
}

function serializeJob(job: InternalJob): ScriptJobInfo {
  return {
    id: job.id,
    scriptName: job.scriptName,
    runtime: job.runtime,
    status: job.status,
    pid: job.pid,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    exitCode: job.exitCode,
    lineCount: job.logs.length,
  };
}

export function startScriptJob(scriptName: string): ScriptJobInfo {
  ensureCloudHome();
  const safeName = path.basename(scriptName);
  const scriptPath = resolveWorkspacePath(path.join('scripts', safeName));
  if (!fs.existsSync(scriptPath) || fs.statSync(scriptPath).isDirectory()) {
    throw new Error(`Script "${safeName}" not found in ~/scripts.`);
  }

  const ext = path.extname(safeName).toLowerCase();
  let cmd = '/bin/bash';
  let args = [scriptPath];
  let runtime: 'bash' | 'python3' | 'node' = 'bash';

  if (ext === '.py') {
    cmd = 'python3';
    args = ['-u', scriptPath];
    runtime = 'python3';
  } else if (ext === '.js' || ext === '.mjs') {
    cmd = process.execPath;
    args = [scriptPath];
    runtime = 'node';
  }

  const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const child = spawn(cmd, args, {
    cwd: CLOUD_HOME,
    env: {
      ...process.env,
      HOME: CLOUD_HOME,
      PYTHONUNBUFFERED: '1',
    },
  });

  const job: InternalJob = {
    id,
    scriptName: safeName,
    runtime,
    status: 'running',
    pid: child.pid ?? null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
    lineCount: 0,
    process: child,
    logs: [],
  };
  jobs.set(id, job);

  appendJobLog(job, 'system', `Started ${safeName} (${runtime}, PID ${child.pid ?? 'unknown'})`);
  jobEvents.emit('status', serializeJob(job));

  child.stdout?.on('data', (chunk: Buffer) => {
    appendJobLog(job, 'stdout', chunk.toString('utf8'));
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    appendJobLog(job, 'stderr', chunk.toString('utf8'));
  });

  child.on('error', (err) => {
    job.status = 'failed';
    job.endedAt = new Date().toISOString();
    appendJobLog(job, 'system', `Process error: ${err.message}`);
    jobEvents.emit('status', serializeJob(job));
  });

  child.on('close', (code, signal) => {
    job.endedAt = new Date().toISOString();
    job.exitCode = code;
    if (job.status === 'running') {
      job.status = signal ? 'stopped' : code === 0 ? 'completed' : 'failed';
    }
    job.process = null;
    appendJobLog(
      job,
      'system',
      `Exited with ${signal ? `signal ${signal}` : `code ${code ?? 0}`}`
    );
    jobEvents.emit('status', serializeJob(job));
  });

  return serializeJob(job);
}

export function stopScriptJob(jobId: string): ScriptJobInfo {
  const job = jobs.get(jobId);
  if (!job) {
    throw new Error('Job not found.');
  }
  if (job.process && job.status === 'running') {
    job.status = 'stopped';
    appendJobLog(job, 'system', `Sending SIGTERM to PID ${job.pid}...`);
    job.process.kill('SIGTERM');
    const procRef = job.process;
    setTimeout(() => {
      if (procRef && !procRef.killed) {
        try {
          procRef.kill('SIGKILL');
        } catch {
          // Process already exited
        }
      }
    }, 2000);
    jobEvents.emit('status', serializeJob(job));
  }
  return serializeJob(job);
}

export function listScriptJobs(): ScriptJobInfo[] {
  return Array.from(jobs.values())
    .map(serializeJob)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function getJobLogs(jobId: string): LogLine[] {
  const job = jobs.get(jobId);
  return job ? [...job.logs] : [];
}

export function runShellCommand(
  command: string,
  cwdRel = ''
): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  cwd: string;
  durationMs: number;
}> {
  ensureCloudHome();
  const trimmed = command.trim();
  if (!trimmed) {
    return Promise.resolve({
      stdout: '',
      stderr: '',
      exitCode: 0,
      cwd: cwdRel || '.',
      durationMs: 0,
    });
  }

  let workingDir = resolveWorkspacePath(cwdRel);
  if (!fs.existsSync(workingDir) || !fs.statSync(workingDir).isDirectory()) {
    workingDir = CLOUD_HOME;
  }

  // Handle simple standalone `cd <dir>` cleanly
  if (/^cd(\s+.*)?$/.test(trimmed)) {
    const targetArg = trimmed.replace(/^cd\s*/, '').trim();
    const nextTarget =
      !targetArg || targetArg === '~'
        ? CLOUD_HOME
        : path.resolve(workingDir, targetArg);
    if (nextTarget !== CLOUD_HOME && !nextTarget.startsWith(CLOUD_HOME + path.sep)) {
      return Promise.resolve({
        stdout: '',
        stderr: 'cd: access restricted to ~/cloud_home workspace\n',
        exitCode: 1,
        cwd: path.relative(CLOUD_HOME, workingDir).split(path.sep).join('/') || '.',
        durationMs: 2,
      });
    }
    if (!fs.existsSync(nextTarget) || !fs.statSync(nextTarget).isDirectory()) {
      return Promise.resolve({
        stdout: '',
        stderr: `cd: ${targetArg}: No such directory\n`,
        exitCode: 1,
        cwd: path.relative(CLOUD_HOME, workingDir).split(path.sep).join('/') || '.',
        durationMs: 2,
      });
    }
    const nextRel = path.relative(CLOUD_HOME, nextTarget).split(path.sep).join('/') || '.';
    return Promise.resolve({
      stdout: '',
      stderr: '',
      exitCode: 0,
      cwd: nextRel,
      durationMs: 2,
    });
  }

  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn('/bin/bash', ['-lc', trimmed], {
      cwd: workingDir,
      env: {
        ...process.env,
        HOME: CLOUD_HOME,
      },
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, 30_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 64_000) {
        stdout += chunk.toString('utf8');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 64_000) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        stderr += '\nCommand exceeded 30s interactive timeout. Use Script Runner for long-running background scripts.';
      }
      resolve({
        stdout,
        stderr,
        exitCode: code,
        cwd: path.relative(CLOUD_HOME, workingDir).split(path.sep).join('/') || '.',
        durationMs: Date.now() - started,
      });
    });
  });
}

export function getLinuxSystemStats() {
  ensureCloudHome();
  let distro = `${os.type()} ${os.release()}`;
  try {
    const releaseRaw = fs.readFileSync('/etc/os-release', 'utf8');
    const match = releaseRaw.match(/^PRETTY_NAME="([^"]+)"/m);
    if (match?.[1]) {
      distro = match[1];
    }
  } catch {
    // Use os fallback
  }

  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;

  let diskTotal = 0;
  let diskFree = 0;
  try {
    const stat = fs.statfsSync(CLOUD_HOME);
    diskTotal = Number(stat.blocks) * Number(stat.bsize);
    diskFree = Number(stat.bavail) * Number(stat.bsize);
  } catch {
    // Ignore if unavailable
  }

  const runningJobs = Array.from(jobs.values()).filter((j) => j.status === 'running').length;

  return {
    distro,
    kernel: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    hostname: os.hostname(),
    cpuModel: os.cpus()[0]?.model || 'Virtual x86_64 CPU',
    cpuCores: os.cpus().length,
    loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
    uptimeSeconds: Math.floor(os.uptime()),
    memory: {
      totalMb: Math.round(totalMem / 1024 / 1024),
      usedMb: Math.round(usedMem / 1024 / 1024),
      freeMb: Math.round(freeMem / 1024 / 1024),
      usedPercent: Math.round((usedMem / totalMem) * 100),
    },
    disk: {
      totalGb: Number((diskTotal / 1024 / 1024 / 1024).toFixed(1)),
      freeGb: Number((diskFree / 1024 / 1024 / 1024).toFixed(1)),
    },
    runningJobs,
    workspacePath: CLOUD_HOME,
  };
}
