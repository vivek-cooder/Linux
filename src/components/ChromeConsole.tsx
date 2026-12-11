import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Globe,
  Pause,
  Play,
  Plus,
  Power,
  RefreshCw,
  Send,
  Terminal,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { apiFetch, apiFetchBinaryUrl } from '../lib/api';
import { uploadBase64ToDrive } from '../lib/driveClient';

export interface ChromeStatus {
  running: boolean;
  activeTabId: string | null;
  tabs: Array<{ id: string; title: string; url: string; active: boolean }>;
  currentUrl: string;
  title: string;
  viewport: { width: number; height: number };
  consoleCount: number;
}

interface ChromeConsoleEntry {
  id: number;
  timestamp: string;
  level: string;
  text: string;
}

interface ChromeConsoleProps {
  driveToken: string | null;
  driveRootId: string | null;
  onStatusChange?: (status: ChromeStatus) => void;
  onNeedDriveToken: () => void;
}

export function ChromeConsole({
  driveToken,
  driveRootId,
  onStatusChange,
  onNeedDriveToken,
}: ChromeConsoleProps) {
  const [status, setStatus] = useState<ChromeStatus | null>(null);
  const [urlInput, setUrlInput] = useState('https://example.com');
  const [typeInput, setTypeInput] = useState('');
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [autoStream, setAutoStream] = useState(true);
  const [busy, setBusy] = useState(false);
  const [savingDrive, setSavingDrive] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showConsole, setShowConsole] = useState(false);
  const [consoleEntries, setConsoleEntries] = useState<ChromeConsoleEntry[]>([]);
  const prevObjectUrlRef = useRef<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  const syncStatus = useCallback(
    (next: ChromeStatus) => {
      setStatus(next);
      onStatusChange?.(next);
      if (next.currentUrl && next.currentUrl !== 'about:blank') {
        setUrlInput(next.currentUrl);
      }
    },
    [onStatusChange]
  );

  const refreshScreenshot = useCallback(async () => {
    try {
      const nextUrl = await apiFetchBinaryUrl(`/api/chrome/screenshot?q=75&t=${Date.now()}`);
      if (prevObjectUrlRef.current) {
        URL.revokeObjectURL(prevObjectUrlRef.current);
      }
      prevObjectUrlRef.current = nextUrl;
      setFrameUrl(nextUrl);
    } catch {
      // Browser may be stopped
    }
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const data = await apiFetch<{ chrome: ChromeStatus }>('/api/chrome/status');
      syncStatus(data.chrome);
      if (data.chrome.running) {
        await refreshScreenshot();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to fetch browser status.');
    }
  }, [refreshScreenshot, syncStatus]);

  useEffect(() => {
    void loadStatus();
    return () => {
      if (prevObjectUrlRef.current) {
        URL.revokeObjectURL(prevObjectUrlRef.current);
      }
    };
  }, [loadStatus]);

  useEffect(() => {
    if (!autoStream || !status?.running) return;
    const timer = setInterval(() => {
      void refreshScreenshot();
      if (showConsole) {
        void apiFetch<{ logs: ChromeConsoleEntry[] }>('/api/chrome/console')
          .then((res) => setConsoleEntries(res.logs))
          .catch(() => {});
      }
    }, 1500);
    return () => clearInterval(timer);
  }, [autoStream, status?.running, showConsole, refreshScreenshot]);

  const handleLaunch = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const data = await apiFetch<{ chrome: ChromeStatus }>('/api/chrome/launch', {
        method: 'POST',
      });
      syncStatus(data.chrome);
      await refreshScreenshot();
      setFeedback('Chrome browser started on Linux host.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start Chrome.');
    } finally {
      setBusy(false);
    }
  };

  const handleCloseBrowser = async () => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const data = await apiFetch<{ chrome: ChromeStatus }>('/api/chrome/close', {
        method: 'POST',
      });
      syncStatus(data.chrome);
      setFrameUrl(null);
      setFeedback('Chrome browser stopped.');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to stop Chrome.');
    } finally {
      setBusy(false);
    }
  };

  const handleNavigate = async (e: FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const data = await apiFetch<{ chrome: ChromeStatus }>('/api/chrome/navigate', {
        method: 'POST',
        body: JSON.stringify({ url: urlInput.trim() }),
      });
      syncStatus(data.chrome);
      await refreshScreenshot();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Navigation failed.');
    } finally {
      setBusy(false);
    }
  };

  const sendAction = async (payload: Record<string, unknown>) => {
    setErrorMsg(null);
    try {
      const data = await apiFetch<{ chrome: ChromeStatus }>('/api/chrome/action', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      syncStatus(data.chrome);
      setTimeout(() => void refreshScreenshot(), 180);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Action failed.');
    }
  };

  const handleViewportClick = async (e: MouseEvent<HTMLImageElement>) => {
    if (!imgRef.current || !status?.running) return;
    const rect = imgRef.current.getBoundingClientRect();
    const scaleX = (status.viewport.width || 1280) / rect.width;
    const scaleY = (status.viewport.height || 800) / rect.height;
    const x = Math.round((e.clientX - rect.left) * scaleX);
    const y = Math.round((e.clientY - rect.top) * scaleY);
    await sendAction({ type: 'click', x, y });
  };

  const handleTypeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!typeInput) return;
    const textToSend = typeInput;
    setTypeInput('');
    await sendAction({ type: 'type', text: textToSend });
  };

  const handleCaptureLocal = async () => {
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        capture: { name: string; relativePath: string; size: number };
      }>('/api/chrome/capture', { method: 'POST' });
      setFeedback(`Saved capture to workspace: ${res.capture.relativePath}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Capture failed.');
    }
  };

  const handleCaptureToDrive = async () => {
    if (!driveToken || !driveRootId) {
      onNeedDriveToken();
      return;
    }
    setSavingDrive(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        capture: { name: string; relativePath: string; size: number; base64: string };
      }>('/api/chrome/capture', { method: 'POST' });

      await uploadBase64ToDrive(driveToken, {
        name: res.capture.name,
        contentBase64: res.capture.base64,
        mimeType: 'image/png',
        parentId: driveRootId,
      });
      setFeedback(`Uploaded ${res.capture.name} directly to Google Drive.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Drive upload failed.');
    } finally {
      setSavingDrive(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Globe className="h-5 w-5 text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-slate-100">Remote Chrome Browser</h2>
              <p className="text-xs text-slate-400">
                {status?.running
                  ? `Running (${status.viewport.width}×${status.viewport.height}) · ${status.tabs.length} tab(s)`
                  : 'Browser stopped · Click Start Chrome to open a cloud session'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!status?.running ? (
              <button
                type="button"
                onClick={() => void handleLaunch()}
                disabled={busy}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Play className="h-3.5 w-3.5" />
                <span>{busy ? 'Starting...' : 'Start Chrome'}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setAutoStream((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  {autoStream ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                  <span>{autoStream ? 'Pause Stream' : 'Resume Stream'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCaptureLocal()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <Camera className="h-3.5 w-3.5" />
                  <span>Save Local</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCaptureToDrive()}
                  disabled={savingDrive}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <CloudUpload className="h-3.5 w-3.5" />
                  <span>{savingDrive ? 'Uploading...' : 'Save to Drive'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCloseBrowser()}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-300 transition-colors hover:bg-red-500/20 whitespace-nowrap shrink-0"
                >
                  <Power className="h-3.5 w-3.5" />
                  <span>Stop</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Tab Strip */}
        {status?.running && (
          <div className="mt-4 flex items-center gap-1.5 overflow-x-auto border-t border-slate-800 pt-3">
            {status.tabs.map((tab) => (
              <div
                key={tab.id}
                className={`flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs transition-colors shrink-0 ${
                  tab.active
                    ? 'border-blue-500/50 bg-blue-500/15 text-slate-100'
                    : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:text-slate-200'
                }`}
              >
                <button
                  type="button"
                  onClick={() =>
                    void apiFetch<{ chrome: ChromeStatus }>('/api/chrome/tabs/switch', {
                      method: 'POST',
                      body: JSON.stringify({ tabId: tab.id }),
                    }).then((res) => {
                      syncStatus(res.chrome);
                      void refreshScreenshot();
                    })
                  }
                  className="max-w-[160px] truncate text-left font-medium"
                >
                  {tab.title || 'New Tab'}
                </button>
                {status.tabs.length > 1 && (
                  <button
                    type="button"
                    onClick={() =>
                      void apiFetch<{ chrome: ChromeStatus }>(`/api/chrome/tabs/${tab.id}`, {
                        method: 'DELETE',
                      }).then((res) => {
                        syncStatus(res.chrome);
                        void refreshScreenshot();
                      })
                    }
                    className="rounded p-0.5 text-slate-400 hover:bg-slate-700 hover:text-white"
                    aria-label={`Close ${tab.title}`}
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            ))}
            <button
              type="button"
              onClick={() =>
                void apiFetch<{ chrome: ChromeStatus }>('/api/chrome/tabs', {
                  method: 'POST',
                  body: JSON.stringify({}),
                }).then((res) => {
                  syncStatus(res.chrome);
                  void refreshScreenshot();
                })
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800 whitespace-nowrap shrink-0"
              aria-label="Open new tab"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Tab</span>
            </button>
          </div>
        )}

        {/* Navigation Toolbar */}
        <form onSubmit={(e) => void handleNavigate(e)} className="mt-3 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void sendAction({ type: 'back' })}
              disabled={!status?.running}
              className="rounded-lg border border-slate-800 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
              aria-label="Back"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void sendAction({ type: 'forward' })}
              disabled={!status?.running}
              className="rounded-lg border border-slate-800 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
              aria-label="Forward"
            >
              <ArrowRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void sendAction({ type: 'reload' })}
              disabled={!status?.running}
              className="rounded-lg border border-slate-800 bg-slate-900 p-2 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
              aria-label="Reload"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>

          <input
            type="text"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            placeholder="https://example.com"
            aria-label="Browser URL"
            className="min-w-[200px] flex-1 rounded-lg border border-slate-700/80 bg-[#0B0F17] px-3.5 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
          />

          <button
            type="submit"
            disabled={busy}
            className="rounded-lg bg-slate-800 px-4 py-2 text-xs font-medium text-slate-100 transition-colors hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            Go
          </button>
        </form>

        {feedback && (
          <p className="mt-3 text-xs text-emerald-400">{feedback}</p>
        )}
        {errorMsg && (
          <p className="mt-3 text-xs text-red-400">{errorMsg}</p>
        )}
      </div>

      {/* Live Viewport Frame */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#070A10]">
        {status?.running && frameUrl ? (
          <div className="relative">
            <img
              ref={imgRef}
              src={frameUrl}
              alt={status.title || 'Live Chrome Viewport'}
              onClick={(e) => void handleViewportClick(e)}
              className="block w-full cursor-crosshair select-none object-contain"
            />
          </div>
        ) : (
          <div className="flex min-h-[360px] flex-col items-center justify-center p-8 text-center">
            <Globe className="h-10 w-10 text-slate-600" />
            <p className="mt-3 text-sm font-medium text-slate-200">
              Chrome viewport is offline
            </p>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Start Chrome above or enter a URL and click Go to render websites inside your cloud Linux container.
            </p>
          </div>
        )}

        {/* Remote Touch/Keyboard Bar for Any Device */}
        {status?.running && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 bg-[#131A26] p-3">
            <form onSubmit={(e) => void handleTypeSubmit(e)} className="flex flex-1 items-center gap-2 min-w-[220px]">
              <input
                type="text"
                value={typeInput}
                onChange={(e) => setTypeInput(e.target.value)}
                placeholder="Type text into focused page element..."
                aria-label="Type into remote browser"
                className="flex-1 rounded-lg border border-slate-700/80 bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 whitespace-nowrap shrink-0"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Send</span>
              </button>
            </form>

            <div className="flex flex-wrap items-center gap-1.5">
              {(['Enter', 'Tab', 'Backspace', 'Escape'] as const).map((keyName) => (
                <button
                  key={keyName}
                  type="button"
                  onClick={() => void sendAction({ type: 'key', key: keyName })}
                  className="rounded-md border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 font-mono text-[11px] text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0"
                >
                  {keyName}
                </button>
              ))}
              <button
                type="button"
                onClick={() => void sendAction({ type: 'scroll', deltaY: -450 })}
                className="rounded-md border border-slate-700 bg-slate-800/80 p-1.5 text-slate-200 hover:bg-slate-700"
                aria-label="Scroll up"
              >
                <ChevronUp className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void sendAction({ type: 'scroll', deltaY: 450 })}
                className="rounded-md border border-slate-700 bg-slate-800/80 p-1.5 text-slate-200 hover:bg-slate-700"
                aria-label="Scroll down"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Chrome DevTools Console */}
      <div className="rounded-xl border border-slate-800 bg-[#131A26]">
        <button
          type="button"
          onClick={() => {
            const next = !showConsole;
            setShowConsole(next);
            if (next) {
              void apiFetch<{ logs: ChromeConsoleEntry[] }>('/api/chrome/console')
                .then((res) => setConsoleEntries(res.logs))
                .catch(() => {});
            }
          }}
          className="flex w-full items-center justify-between px-4 py-3 text-left text-xs font-medium text-slate-300 hover:text-slate-100"
        >
          <span className="inline-flex items-center gap-2">
            <Terminal className="h-4 w-4 text-slate-400" />
            <span>Browser Console Output ({status?.consoleCount ?? consoleEntries.length})</span>
          </span>
          {showConsole ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
        </button>

        {showConsole && (
          <div className="max-h-52 overflow-y-auto border-t border-slate-800 bg-[#070A10] p-3 font-mono text-xs">
            {consoleEntries.length === 0 ? (
              <p className="text-slate-500">No browser console messages recorded yet.</p>
            ) : (
              consoleEntries.map((entry) => (
                <div key={entry.id} className="flex gap-3 py-1 border-b border-slate-900/70 last:border-b-0">
                  <span className="shrink-0 text-slate-500 tabular-nums">
                    {entry.timestamp.slice(11, 19)}
                  </span>
                  <span
                    className={`shrink-0 uppercase ${
                      entry.level === 'error' || entry.level === 'pageerror'
                        ? 'text-red-400'
                        : entry.level === 'warning'
                          ? 'text-amber-400'
                          : 'text-blue-400'
                    }`}
                  >
                    {entry.level}
                  </span>
                  <span className="break-all text-slate-200">{entry.text}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
