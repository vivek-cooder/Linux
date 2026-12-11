import {
  CheckCircle2,
  CloudUpload,
  FileCode2,
  Play,
  Plus,
  Save,
  Square,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { apiFetch } from '../lib/api';
import { uploadBase64ToDrive } from '../lib/driveClient';
import { getIdToken } from '../lib/firebase';
import { ConfirmModal } from './ConfirmModal';

interface SavedScript {
  name: string;
  relativePath: string;
  runtime: 'bash' | 'python3' | 'node';
  size: number;
  modifiedAt: string;
}

interface ScriptJob {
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

interface LogLine {
  id: number;
  jobId: string;
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  text: string;
}

interface ScriptRunnerProps {
  driveToken: string | null;
  driveRootId: string | null;
  onNeedDriveToken: () => void;
  onJobsUpdate?: (runningCount: number) => void;
}

export function ScriptRunner({
  driveToken,
  driveRootId,
  onNeedDriveToken,
  onJobsUpdate,
}: ScriptRunnerProps) {
  const [scripts, setScripts] = useState<SavedScript[]>([]);
  const [selectedName, setSelectedName] = useState<string>('');
  const [code, setCode] = useState<string>('');
  const [dirty, setDirty] = useState(false);
  const [jobs, setJobs] = useState<ScriptJob[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [newScriptName, setNewScriptName] = useState('');
  const [showNewForm, setShowNewForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [syncingDrive, setSyncingDrive] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  const loadScriptsAndJobs = useCallback(async () => {
    try {
      const [scriptsRes, jobsRes] = await Promise.all([
        apiFetch<{ scripts: SavedScript[] }>('/api/scripts'),
        apiFetch<{ jobs: ScriptJob[] }>('/api/jobs'),
      ]);
      setScripts(scriptsRes.scripts);
      setJobs(jobsRes.jobs);
      onJobsUpdate?.(jobsRes.jobs.filter((j) => j.status === 'running').length);

      if (!selectedName && scriptsRes.scripts.length > 0) {
        const first = scriptsRes.scripts[0];
        setSelectedName(first.name);
        const fileRes = await apiFetch<{ file: { textContent: string | null } }>(
          `/api/files/read?path=${encodeURIComponent(first.relativePath)}`
        );
        setCode(fileRes.file.textContent ?? '');
        setDirty(false);
      }
      if (!selectedJobId && jobsRes.jobs.length > 0) {
        const firstJob = jobsRes.jobs[0];
        setSelectedJobId(firstJob.id);
        const logRes = await apiFetch<{ logs: LogLine[] }>(`/api/jobs/${firstJob.id}/logs`);
        setLogs(logRes.logs);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to load scripts.');
    }
  }, [onJobsUpdate, selectedJobId, selectedName]);

  useEffect(() => {
    void loadScriptsAndJobs();
  }, [loadScriptsAndJobs]);

  // Authenticated SSE stream for live background script logs
  useEffect(() => {
    const controller = new AbortController();
    let closed = false;

    async function connectStream() {
      try {
        const token = await getIdToken();
        if (!token || closed) return;

        const resp = await fetch('/api/jobs/stream', {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) return;

        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';

          for (const frame of frames) {
            const lines = frame.split('\n');
            let eventType = 'message';
            let dataStr = '';
            for (const line of lines) {
              if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataStr += line.slice(5).trim();
              }
            }
            if (!dataStr) continue;

            if (eventType === 'log') {
              const entry = JSON.parse(dataStr) as LogLine;
              setLogs((prev) => {
                if (selectedJobId && entry.jobId !== selectedJobId) return prev;
                const next = [...prev, entry];
                return next.length > 500 ? next.slice(-500) : next;
              });
            } else if (eventType === 'status') {
              const updatedJob = JSON.parse(dataStr) as ScriptJob;
              setJobs((prev) => {
                const exists = prev.some((j) => j.id === updatedJob.id);
                const next = exists
                  ? prev.map((j) => (j.id === updatedJob.id ? updatedJob : j))
                  : [updatedJob, ...prev];
                onJobsUpdate?.(next.filter((j) => j.status === 'running').length);
                return next;
              });
            }
          }
        }
      } catch {
        // Aborted or reconnecting
      }
    }

    void connectStream();
    return () => {
      closed = true;
      controller.abort();
    };
  }, [onJobsUpdate, selectedJobId]);

  useEffect(() => {
    if (logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [logs]);

  const handleSelectScript = async (script: SavedScript) => {
    setErrorMsg(null);
    setFeedback(null);
    setSelectedName(script.name);
    try {
      const res = await apiFetch<{ file: { textContent: string | null } }>(
        `/api/files/read?path=${encodeURIComponent(script.relativePath)}`
      );
      setCode(res.file.textContent ?? '');
      setDirty(false);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to open script.');
    }
  };

  const handleSaveScript = async () => {
    if (!selectedName) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      await apiFetch('/api/scripts/save', {
        method: 'POST',
        body: JSON.stringify({ name: selectedName, content: code }),
      });
      setDirty(false);
      setFeedback(`Saved ${selectedName}`);
      const scriptsRes = await apiFetch<{ scripts: SavedScript[] }>('/api/scripts');
      setScripts(scriptsRes.scripts);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save script.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateScript = async (e: FormEvent) => {
    e.preventDefault();
    const clean = newScriptName.trim();
    if (!clean) return;
    const finalName = /\.(py|sh|js|mjs)$/i.test(clean) ? clean : `${clean}.py`;
    const template = finalName.endsWith('.py')
      ? '#!/usr/bin/env python3\nimport time\n\nprint("Script started...")\nfor i in range(5):\n    print(f"Step {i + 1}/5 complete")\n    time.sleep(2)\n'
      : finalName.endsWith('.sh')
        ? '#!/usr/bin/env bash\nset -euo pipefail\necho "Running task on $(uname -a)"\n'
        : 'console.log("Node script running on Linux cloud host");\n';

    setBusy(true);
    setErrorMsg(null);
    try {
      await apiFetch('/api/scripts/save', {
        method: 'POST',
        body: JSON.stringify({ name: finalName, content: template }),
      });
      const scriptsRes = await apiFetch<{ scripts: SavedScript[] }>('/api/scripts');
      setScripts(scriptsRes.scripts);
      setSelectedName(finalName);
      setCode(template);
      setDirty(false);
      setNewScriptName('');
      setShowNewForm(false);
      setFeedback(`Created ${finalName}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create script.');
    } finally {
      setBusy(false);
    }
  };

  const handleRunSelected = async () => {
    if (!selectedName) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      if (dirty) {
        await apiFetch('/api/scripts/save', {
          method: 'POST',
          body: JSON.stringify({ name: selectedName, content: code }),
        });
        setDirty(false);
      }
      const res = await apiFetch<{ job: ScriptJob }>('/api/jobs/start', {
        method: 'POST',
        body: JSON.stringify({ scriptName: selectedName }),
      });
      setSelectedJobId(res.job.id);
      const logRes = await apiFetch<{ logs: LogLine[] }>(`/api/jobs/${res.job.id}/logs`);
      setLogs(logRes.logs);
      setJobs((prev) => {
        const next = [res.job, ...prev.filter((j) => j.id !== res.job.id)];
        onJobsUpdate?.(next.filter((j) => j.status === 'running').length);
        return next;
      });
      setFeedback(`Running ${selectedName} in background (PID ${res.job.pid ?? 'active'}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start script.');
    } finally {
      setBusy(false);
    }
  };

  const handleStopJob = async (jobId: string) => {
    try {
      await apiFetch(`/api/jobs/${jobId}/stop`, { method: 'POST' });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to stop job.');
    }
  };

  const handleSelectJob = async (jobId: string) => {
    setSelectedJobId(jobId);
    try {
      const logRes = await apiFetch<{ logs: LogLine[] }>(`/api/jobs/${jobId}/logs`);
      setLogs(logRes.logs);
    } catch {
      // Ignore
    }
  };

  const handleSyncToDrive = async () => {
    if (!selectedName) return;
    if (!driveToken || !driveRootId) {
      onNeedDriveToken();
      return;
    }
    setSyncingDrive(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const bytes = new TextEncoder().encode(code);
      let binary = '';
      for (const b of bytes) {
        binary += String.fromCharCode(b);
      }
      await uploadBase64ToDrive(driveToken, {
        name: selectedName,
        contentBase64: btoa(binary),
        mimeType: 'text/plain',
        parentId: driveRootId,
      });
      setFeedback(`Uploaded ${selectedName} to Google Drive.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Drive upload failed.');
    } finally {
      setSyncingDrive(false);
    }
  };

  const confirmDeleteScript = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await apiFetch(`/api/scripts/${encodeURIComponent(deleteTarget)}`, {
        method: 'DELETE',
      });
      const scriptsRes = await apiFetch<{ scripts: SavedScript[] }>('/api/scripts');
      setScripts(scriptsRes.scripts);
      if (selectedName === deleteTarget) {
        const next = scriptsRes.scripts[0];
        if (next) {
          await handleSelectScript(next);
        } else {
          setSelectedName('');
          setCode('');
        }
      }
      setFeedback(`Deleted ${deleteTarget}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete script.');
    } finally {
      setBusy(false);
      setDeleteTarget(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Script List Sidebar */}
        <section className="rounded-xl border border-slate-800 bg-[#131A26] p-4 lg:col-span-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Saved Scripts</h2>
              <p className="text-xs text-slate-400">~/cloud_home/scripts</p>
            </div>
            <button
              type="button"
              onClick={() => setShowNewForm((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New</span>
            </button>
          </div>

          {showNewForm && (
            <form onSubmit={(e) => void handleCreateScript(e)} className="mt-3 flex gap-2">
              <input
                type="text"
                value={newScriptName}
                onChange={(e) => setNewScriptName(e.target.value)}
                placeholder="task.py or job.sh"
                aria-label="New script filename"
                className="flex-1 rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
              />
              <button
                type="submit"
                className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 whitespace-nowrap shrink-0"
              >
                Create
              </button>
            </form>
          )}

          <div className="mt-4 divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-[#0B0F17]">
            {scripts.length === 0 ? (
              <p className="p-4 text-xs text-slate-400">No scripts saved yet. Create one above.</p>
            ) : (
              scripts.map((s) => (
                <div
                  key={s.name}
                  className={`flex items-center justify-between gap-2 px-3 py-2.5 transition-colors ${
                    selectedName === s.name ? 'bg-blue-500/10' : 'hover:bg-slate-800/40'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void handleSelectScript(s)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <FileCode2 className="h-4 w-4 shrink-0 text-blue-400" />
                    <div className="min-w-0">
                      <p className="truncate font-mono text-xs font-medium text-slate-100">
                        {s.name}
                      </p>
                      <p className="text-[11px] text-slate-400 tabular-nums">
                        {s.runtime} · {s.size} B
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteTarget(s.name)}
                    className="rounded p-1.5 text-slate-500 hover:bg-red-500/15 hover:text-red-400"
                    aria-label={`Delete ${s.name}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Code Editor & Actions */}
        <section className="flex flex-col rounded-xl border border-slate-800 bg-[#131A26] p-4 lg:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-mono text-sm font-semibold text-slate-100">
                {selectedName || 'Select or create a script'}
                {dirty ? ' (unsaved)' : ''}
              </h2>
              <p className="text-xs text-slate-400">
                Supports Python 3 (.py), Bash (.sh), and Node.js (.js)
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSaveScript()}
                disabled={!selectedName || busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Save className="h-3.5 w-3.5" />
                <span>Save</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSyncToDrive()}
                disabled={!selectedName || syncingDrive}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <CloudUpload className="h-3.5 w-3.5" />
                <span>{syncingDrive ? 'Syncing...' : 'Save to Drive'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRunSelected()}
                disabled={!selectedName || busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Play className="h-3.5 w-3.5" />
                <span>Run Background Script</span>
              </button>
            </div>
          </div>

          <textarea
            value={code}
            onChange={(e) => {
              setCode(e.target.value);
              setDirty(true);
            }}
            spellCheck={false}
            aria-label="Script code editor"
            className="mt-3 min-h-[260px] w-full flex-1 rounded-lg border border-slate-800 bg-[#070A10] p-4 font-mono text-xs leading-relaxed text-slate-100 focus:border-blue-500 focus:outline-none"
          />

          {feedback && <p className="mt-2.5 text-xs text-emerald-400">{feedback}</p>}
          {errorMsg && <p className="mt-2.5 text-xs text-red-400">{errorMsg}</p>}
        </section>
      </div>

      {/* Background Jobs & Live Streaming Output */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <section className="rounded-xl border border-slate-800 bg-[#131A26] p-4 lg:col-span-5">
          <h3 className="text-sm font-semibold text-slate-100">Background Processes</h3>
          <p className="text-xs text-slate-400">Click any execution to inspect live output</p>

          <div className="mt-3 overflow-x-auto rounded-lg border border-slate-800 bg-[#0B0F17]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="px-3 py-2.5 font-medium">Script</th>
                  <th className="px-3 py-2.5 font-medium">Status</th>
                  <th className="px-3 py-2.5 text-right font-medium">PID</th>
                  <th className="px-3 py-2.5 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {jobs.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="px-3 py-6 text-center text-slate-500">
                      No background script runs yet.
                    </td>
                  </tr>
                ) : (
                  jobs.map((job) => (
                    <tr
                      key={job.id}
                      onClick={() => void handleSelectJob(job.id)}
                      className={`cursor-pointer transition-colors ${
                        selectedJobId === job.id ? 'bg-blue-500/10' : 'hover:bg-slate-800/40'
                      }`}
                    >
                      <td className="px-3 py-2.5 font-mono text-slate-100">{job.scriptName}</td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex items-center gap-1.5 ${
                            job.status === 'running'
                              ? 'text-emerald-400'
                              : job.status === 'failed'
                                ? 'text-red-400'
                                : 'text-slate-300'
                          }`}
                        >
                          {job.status === 'running' ? (
                            <Play className="h-3 w-3" />
                          ) : job.status === 'failed' ? (
                            <XCircle className="h-3 w-3" />
                          ) : (
                            <CheckCircle2 className="h-3 w-3" />
                          )}
                          <span className="capitalize">{job.status}</span>
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-400 tabular-nums">
                        {job.pid ?? '-'}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {job.status === 'running' ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleStopJob(job.id);
                            }}
                            className="inline-flex items-center gap-1 rounded bg-red-500/15 px-2 py-1 text-[11px] font-medium text-red-300 hover:bg-red-500/25"
                          >
                            <Square className="h-2.5 w-2.5" />
                            <span>Stop</span>
                          </button>
                        ) : (
                          <span className="font-mono text-[11px] text-slate-500 tabular-nums">
                            exit {job.exitCode ?? 0}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        <section className="flex flex-col rounded-xl border border-slate-800 bg-[#131A26] p-4 lg:col-span-7">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Live Script Output</h3>
              <p className="text-xs text-slate-400">
                Real-time stdout and stderr stream from Linux host
              </p>
            </div>
            <span className="font-mono text-xs text-slate-400 tabular-nums">
              {logs.length} lines
            </span>
          </div>

          <div
            ref={logContainerRef}
            className="mt-3 h-64 overflow-y-auto rounded-lg border border-slate-800 bg-[#070A10] p-3 font-mono text-xs leading-relaxed"
          >
            {logs.length === 0 ? (
              <p className="text-slate-500">
                Run a script above to stream live Linux terminal output here.
              </p>
            ) : (
              logs.map((line) => (
                <div key={line.id} className="flex gap-2.5 py-0.5">
                  <span className="shrink-0 text-slate-500 tabular-nums">
                    {line.timestamp.slice(11, 19)}
                  </span>
                  <span
                    className={`break-all ${
                      line.stream === 'stderr'
                        ? 'text-red-400'
                        : line.stream === 'system'
                          ? 'text-blue-400'
                          : 'text-slate-200'
                    }`}
                  >
                    {line.text}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      <ConfirmModal
        open={Boolean(deleteTarget)}
        title="Delete Linux Script?"
        description={`Are you sure you want to permanently delete "${deleteTarget}" from ~/cloud_home/scripts? This cannot be undone unless backed up in Google Drive.`}
        confirmLabel="Delete Script"
        busy={busy}
        onConfirm={() => void confirmDeleteScript()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
