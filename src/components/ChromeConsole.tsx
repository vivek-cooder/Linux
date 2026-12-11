import {
  ArrowLeft,
  ArrowRight,
  Camera,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Globe,
  Keyboard,
  Pause,
  Play,
  Plus,
  Power,
  RefreshCw,
  Send,
  Terminal,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type TouchEvent,
} from 'react';
import { apiFetch, apiFetchBinaryUrl, streamAuthenticatedSse } from '../lib/api';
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

interface ChromeActionResponse {
  chrome: ChromeStatus;
  frameBase64?: string;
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

const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Delete',
]);

export function ChromeConsole({
  driveToken,
  driveRootId,
  onStatusChange,
  onNeedDriveToken,
}: ChromeConsoleProps) {
  const [status, setStatus] = useState<ChromeStatus | null>(null);
  const [urlInput, setUrlInput] = useState('https://duckduckgo.com');
  const [typeInput, setTypeInput] = useState('');
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [autoStream, setAutoStream] = useState(true);
  const [busy, setBusy] = useState(false);
  const [savingDrive, setSavingDrive] = useState(false);
  const [viewportFocused, setViewportFocused] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showConsole, setShowConsole] = useState(false);
  const [consoleEntries, setConsoleEntries] = useState<ChromeConsoleEntry[]>([]);

  const prevBlobUrlRef = useRef<string | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const viewportBoxRef = useRef<HTMLDivElement | null>(null);
  const streamingRef = useRef(false);
  const pendingCharsRef = useRef('');
  const flushTimerRef = useRef<number | null>(null);
  const wheelBufferRef = useRef<{ dx: number; dy: number; x?: number; y?: number }>({ dx: 0, dy: 0 });
  const wheelTimerRef = useRef<number | null>(null);
  const wheelFlushingRef = useRef(false);
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    lastY: number;
    lastX: number;
    moved: boolean;
  } | null>(null);

  const applyFrameBase64 = useCallback((b64?: string) => {
    if (!b64) return;
    if (prevBlobUrlRef.current) {
      URL.revokeObjectURL(prevBlobUrlRef.current);
      prevBlobUrlRef.current = null;
    }
    setFrameUrl(`data:image/jpeg;base64,${b64}`);
  }, []);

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
    if (streamingRef.current) return;
    streamingRef.current = true;
    try {
      const nextUrl = await apiFetchBinaryUrl(`/api/chrome/screenshot?q=68&t=${Date.now()}`);
      if (prevBlobUrlRef.current) {
        URL.revokeObjectURL(prevBlobUrlRef.current);
      }
      prevBlobUrlRef.current = nextUrl;
      setFrameUrl(nextUrl);
    } catch {
      // Browser may be stopped
    } finally {
      streamingRef.current = false;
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
      if (prevBlobUrlRef.current) {
        URL.revokeObjectURL(prevBlobUrlRef.current);
      }
      if (flushTimerRef.current) {
        window.clearTimeout(flushTimerRef.current);
      }
      if (wheelTimerRef.current) {
        window.clearTimeout(wheelTimerRef.current);
      }
    };
  }, [loadStatus]);

  useEffect(() => {
    if (!autoStream || !status?.running || busy) return;
    const controller = new AbortController();
    let cancelled = false;
    let fallbackTimer: number | null = null;

    const runAdaptiveFallback = async () => {
      while (!cancelled && !controller.signal.aborted) {
        await refreshScreenshot();
        if (cancelled || controller.signal.aborted) break;
        await new Promise<void>((resolve) => {
          fallbackTimer = window.setTimeout(resolve, 450);
        });
      }
    };

    const startStream = async () => {
      while (!cancelled && !controller.signal.aborted) {
        try {
          await streamAuthenticatedSse('/api/chrome/stream', {
            signal: controller.signal,
            onEvent: (eventName, data) => {
              if (eventName === 'frame' && data) {
                applyFrameBase64(data);
              }
            },
          });
        } catch {
          if (cancelled || controller.signal.aborted) break;
          await runAdaptiveFallback();
          break;
        }
        if (!cancelled && !controller.signal.aborted) {
          await new Promise<void>((resolve) => {
            fallbackTimer = window.setTimeout(resolve, 500);
          });
        }
      }
    };

    void startStream();

    return () => {
      cancelled = true;
      controller.abort();
      if (fallbackTimer) {
        window.clearTimeout(fallbackTimer);
      }
    };
  }, [autoStream, status?.running, busy, applyFrameBase64, refreshScreenshot]);

  useEffect(() => {
    if (!showConsole || !status?.running) return;
    const timer = window.setInterval(() => {
      void apiFetch<{ logs: ChromeConsoleEntry[] }>('/api/chrome/console')
        .then((res) => setConsoleEntries(res.logs))
        .catch(() => {});
    }, 2000);
    return () => window.clearInterval(timer);
  }, [showConsole, status?.running]);

  const navigateToUrl = useCallback(
    async (rawUrl: string) => {
      const target = rawUrl.trim();
      if (!target || busy) return;
      setUrlInput(target);
      setBusy(true);
      setErrorMsg(null);
      setFeedback(`Loading ${target}...`);
      try {
        const data = await apiFetch<ChromeActionResponse>(
          '/api/chrome/navigate',
          {
            method: 'POST',
            body: JSON.stringify({ url: target }),
          },
          45_000
        );
        syncStatus(data.chrome);
        if (data.frameBase64) {
          applyFrameBase64(data.frameBase64);
        } else {
          await refreshScreenshot();
        }
        setFeedback(null);
      } catch (err) {
        setFeedback(null);
        setErrorMsg(err instanceof Error ? err.message : 'Navigation failed.');
        void loadStatus();
      } finally {
        setBusy(false);
      }
    },
    [applyFrameBase64, busy, loadStatus, refreshScreenshot, syncStatus]
  );

  const handleLaunch = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback('Starting Chrome inside Linux container...');
    let launched = false;
    try {
      const data = await apiFetch<ChromeActionResponse>(
        '/api/chrome/launch',
        { method: 'POST' },
        90_000
      );
      syncStatus(data.chrome);
      if (data.frameBase64) {
        applyFrameBase64(data.frameBase64);
      }
      launched = true;
      setFeedback('Chrome started · Opening DuckDuckGo...');
      const navData = await apiFetch<ChromeActionResponse>(
        '/api/chrome/navigate',
        {
          method: 'POST',
          body: JSON.stringify({ url: 'https://duckduckgo.com' }),
        },
        45_000
      );
      syncStatus(navData.chrome);
      if (navData.frameBase64) {
        applyFrameBase64(navData.frameBase64);
      } else {
        await refreshScreenshot();
      }
      setFeedback('Chrome ready on DuckDuckGo (English US).');
    } catch (err) {
      setFeedback(null);
      if (launched) {
        void loadStatus();
      }
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start Chrome.');
    } finally {
      setBusy(false);
    }
  };

  const handleCloseBrowser = async () => {
    if (busy) return;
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
    await navigateToUrl(urlInput);
  };

  const sendAction = useCallback(
    async (payload: Record<string, unknown>) => {
      setErrorMsg(null);
      try {
        const data = await apiFetch<ChromeActionResponse>('/api/chrome/action', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        syncStatus(data.chrome);
        if (data.frameBase64) {
          applyFrameBase64(data.frameBase64);
        } else {
          void refreshScreenshot();
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Action failed.');
      }
    },
    [applyFrameBase64, refreshScreenshot, syncStatus]
  );

  const flushPendingChars = useCallback(async () => {
    if (flushTimerRef.current) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const text = pendingCharsRef.current;
    if (!text) return;
    pendingCharsRef.current = '';
    await sendAction({ type: 'type', text });
  }, [sendAction]);

  const getViewportCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      if (!imgRef.current || !status?.running) return null;
      const rect = imgRef.current.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const scaleX = (status.viewport.width || 1280) / rect.width;
      const scaleY = (status.viewport.height || 800) / rect.height;
      return {
        x: Math.max(0, Math.min(status.viewport.width || 1280, Math.round((clientX - rect.left) * scaleX))),
        y: Math.max(0, Math.min(status.viewport.height || 800, Math.round((clientY - rect.top) * scaleY))),
      };
    },
    [status]
  );

  const flushPendingWheel = useCallback(async () => {
    if (wheelFlushingRef.current) return;
    const buf = wheelBufferRef.current;
    if (Math.abs(buf.dx) < 1 && Math.abs(buf.dy) < 1) return;

    const deltaX = Math.round(buf.dx);
    const deltaY = Math.round(buf.dy);
    const x = buf.x;
    const y = buf.y;
    buf.dx = 0;
    buf.dy = 0;

    wheelFlushingRef.current = true;
    try {
      await sendAction({ type: 'scroll', x, y, deltaX, deltaY });
    } finally {
      wheelFlushingRef.current = false;
      if (Math.abs(wheelBufferRef.current.dx) >= 1 || Math.abs(wheelBufferRef.current.dy) >= 1) {
        void flushPendingWheel();
      }
    }
  }, [sendAction]);

  const queueWheelDelta = useCallback(
    (dx: number, dy: number, clientX?: number, clientY?: number) => {
      const coords =
        typeof clientX === 'number' && typeof clientY === 'number'
          ? getViewportCoords(clientX, clientY)
          : null;
      wheelBufferRef.current.dx += dx;
      wheelBufferRef.current.dy += dy;
      if (coords) {
        wheelBufferRef.current.x = coords.x;
        wheelBufferRef.current.y = coords.y;
      }
      if (wheelTimerRef.current) {
        window.clearTimeout(wheelTimerRef.current);
      }
      wheelTimerRef.current = window.setTimeout(() => {
        wheelTimerRef.current = null;
        void flushPendingWheel();
      }, 65);
    },
    [flushPendingWheel, getViewportCoords]
  );

  useEffect(() => {
    const el = viewportBoxRef.current;
    if (!el || !status?.running) return;

    const handleNativeWheel = (e: globalThis.WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const multiplier = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 400 : 1;
      queueWheelDelta(e.deltaX * multiplier, e.deltaY * multiplier, e.clientX, e.clientY);
    };

    el.addEventListener('wheel', handleNativeWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleNativeWheel);
    };
  }, [status?.running, frameUrl, queueWheelDelta]);

  const handleViewportClick = async (e: MouseEvent<HTMLImageElement>) => {
    if (!status?.running) return;
    viewportBoxRef.current?.focus();
    const coords = getViewportCoords(e.clientX, e.clientY);
    if (!coords) return;
    await sendAction({ type: 'click', x: coords.x, y: coords.y });
  };

  const handleViewportTouchStart = (e: TouchEvent<HTMLDivElement>) => {
    if (!status?.running || e.touches.length !== 1) return;
    const t = e.touches[0];
    touchStateRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      lastX: t.clientX,
      lastY: t.clientY,
      moved: false,
    };
  };

  const handleViewportTouchMove = (e: TouchEvent<HTMLDivElement>) => {
    if (!status?.running || !touchStateRef.current || e.touches.length !== 1) return;
    const t = e.touches[0];
    const stepX = touchStateRef.current.lastX - t.clientX;
    const stepY = touchStateRef.current.lastY - t.clientY;
    const totalMove =
      Math.abs(t.clientX - touchStateRef.current.startX) +
      Math.abs(t.clientY - touchStateRef.current.startY);
    if (totalMove > 8) {
      touchStateRef.current.moved = true;
    }
    touchStateRef.current.lastX = t.clientX;
    touchStateRef.current.lastY = t.clientY;
    if (touchStateRef.current.moved) {
      queueWheelDelta(stepX * 1.4, stepY * 1.4, t.clientX, t.clientY);
    }
  };

  const handleViewportTouchEnd = (e: TouchEvent<HTMLDivElement>) => {
    const state = touchStateRef.current;
    touchStateRef.current = null;
    if (state?.moved) {
      e.preventDefault();
    }
  };

  const handleViewportKeyDown = async (e: KeyboardEvent<HTMLDivElement>) => {
    if (!status?.running) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    if (SPECIAL_KEYS.has(e.key)) {
      e.preventDefault();
      await flushPendingChars();
      await sendAction({ type: 'key', key: e.key });
      return;
    }

    if (e.key === ' ') {
      e.preventDefault();
      pendingCharsRef.current += ' ';
    } else if (e.key.length === 1) {
      e.preventDefault();
      pendingCharsRef.current += e.key;
    } else {
      return;
    }

    if (flushTimerRef.current) {
      window.clearTimeout(flushTimerRef.current);
    }
    flushTimerRef.current = window.setTimeout(() => {
      void flushPendingChars();
    }, 75);
  };

  const sendMobileText = async (pressEnter: boolean) => {
    if (!typeInput) return;
    const textToSend = typeInput;
    setTypeInput('');
    await sendAction({ type: 'type', text: textToSend, pressEnter });
  };

  const handleTypeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await sendMobileText(false);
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
                  ? `Running (${status.viewport.width}×${status.viewport.height}) · English (US) · ${status.tabs.length} tab(s)`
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
                    void apiFetch<ChromeActionResponse>('/api/chrome/tabs/switch', {
                      method: 'POST',
                      body: JSON.stringify({ tabId: tab.id }),
                    }).then((res) => {
                      syncStatus(res.chrome);
                      applyFrameBase64(res.frameBase64);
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
                      void apiFetch<ChromeActionResponse>(`/api/chrome/tabs/${tab.id}`, {
                        method: 'DELETE',
                      }).then((res) => {
                        syncStatus(res.chrome);
                        applyFrameBase64(res.frameBase64);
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
              disabled={busy}
              onClick={() =>
                void apiFetch<ChromeActionResponse>(
                  '/api/chrome/tabs',
                  {
                    method: 'POST',
                    body: JSON.stringify({}),
                  },
                  35_000
                )
                  .then((res) => {
                    syncStatus(res.chrome);
                    applyFrameBase64(res.frameBase64);
                  })
                  .catch((err) => {
                    setErrorMsg(err instanceof Error ? err.message : 'Failed to open tab.');
                  })
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900/60 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap shrink-0"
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
            placeholder="Search DuckDuckGo or enter URL (e.g. https://duckduckgo.com)"
            aria-label="Search DuckDuckGo or enter browser URL"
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

        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span>Quick open:</span>
          {[
            { label: 'DuckDuckGo', url: 'https://duckduckgo.com' },
            { label: 'DDG Lite', url: 'https://lite.duckduckgo.com/lite/' },
            { label: 'Bing', url: 'https://www.bing.com' },
            { label: 'Wikipedia', url: 'https://en.wikipedia.org' },
            { label: 'GitHub', url: 'https://github.com' },
            { label: 'Example.com', url: 'https://example.com' },
          ].map((item) => (
            <button
              key={item.url}
              type="button"
              disabled={busy}
              onClick={() => void navigateToUrl(item.url)}
              className="rounded-md border border-slate-800 bg-[#0B0F17] px-2.5 py-1 text-[11px] text-slate-300 transition-colors hover:border-slate-700 hover:text-white disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              {item.label}
            </button>
          ))}
        </div>

        {feedback && <p className="mt-3 text-xs text-emerald-400">{feedback}</p>}
        {errorMsg && <p className="mt-3 text-xs text-red-400">{errorMsg}</p>}
      </div>

      {/* Live Viewport Frame with Direct Click, Keyboard & Wheel Support */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#070A10]">
        {status?.running && frameUrl ? (
          <div>
            <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0E1420] px-3.5 py-2 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <Keyboard className={`h-3.5 w-3.5 ${viewportFocused ? 'text-blue-400' : 'text-slate-500'}`} />
                <span>
                  {viewportFocused
                    ? 'Direct keyboard & scroll active — wheel/swipe scrolls only inside this browser'
                    : 'Hover or click inside the viewport to scroll & type directly in Chrome'}
                </span>
              </span>
              <span className="hidden sm:inline text-slate-500">1280 × 800</span>
            </div>

            <div
              ref={viewportBoxRef}
              tabIndex={0}
              onFocus={() => setViewportFocused(true)}
              onBlur={() => setViewportFocused(false)}
              onKeyDown={(e) => void handleViewportKeyDown(e)}
              onTouchStart={handleViewportTouchStart}
              onTouchMove={handleViewportTouchMove}
              onTouchEnd={handleViewportTouchEnd}
              className={`relative overscroll-contain touch-none outline-none transition-shadow ${
                viewportFocused ? 'ring-2 ring-inset ring-blue-500/60' : ''
              }`}
            >
              <img
                ref={imgRef}
                src={frameUrl}
                alt={status.title || 'Live Chrome Viewport'}
                onClick={(e) => void handleViewportClick(e)}
                draggable={false}
                className="block w-full cursor-crosshair select-none object-contain"
              />
            </div>
          </div>
        ) : (
          <div className="flex min-h-[360px] flex-col items-center justify-center p-8 text-center">
            <Globe className="h-10 w-10 text-slate-600" />
            <p className="mt-3 text-sm font-medium text-slate-200">
              Chrome viewport is offline
            </p>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Click Start Chrome above to open DuckDuckGo, or type a search query or URL and click Go.
            </p>
          </div>
        )}

        {/* Remote Touch / Mobile Keyboard Bar */}
        {status?.running && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 bg-[#131A26] p-3">
            <form onSubmit={(e) => void handleTypeSubmit(e)} className="flex flex-1 items-center gap-2 min-w-[240px]">
              <input
                type="text"
                value={typeInput}
                onChange={(e) => setTypeInput(e.target.value)}
                placeholder="Mobile/quick text input (click page field first)..."
                aria-label="Type into remote browser"
                className="flex-1 rounded-lg border border-slate-700/80 bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={!typeInput}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Send</span>
              </button>
              <button
                type="button"
                disabled={!typeInput}
                onClick={() => void sendMobileText(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                <span>Send + Enter</span>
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
