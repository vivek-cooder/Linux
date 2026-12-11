import { Eraser, Terminal as TerminalIcon } from 'lucide-react';
import { useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { apiFetch } from '../lib/api';

interface TerminalEntry {
  id: number;
  cwd: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  durationMs: number;
}

const QUICK_COMMANDS = [
  'uname -a',
  'ls -la',
  'python3 --version',
  'node -v',
  'free -m',
  'df -h .',
];

export function LinuxTerminal() {
  const [cwd, setCwd] = useState('.');
  const [command, setCommand] = useState('');
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [running, setRunning] = useState(false);
  const outputRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef(0);

  const executeCommand = async (cmdText: string) => {
    const trimmed = cmdText.trim();
    if (!trimmed || running) return;

    setRunning(true);
    setHistory((prev) => [trimmed, ...prev.slice(0, 49)]);
    setHistoryIdx(-1);
    setCommand('');

    try {
      const res = await apiFetch<{
        stdout: string;
        stderr: string;
        exitCode: number | null;
        cwd: string;
        durationMs: number;
      }>('/api/terminal/exec', {
        method: 'POST',
        body: JSON.stringify({ command: trimmed, cwd }),
      });
      setCwd(res.cwd);
      setEntries((prev) => [
        ...prev,
        {
          id: ++seqRef.current,
          cwd,
          command: trimmed,
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          durationMs: res.durationMs,
        },
      ]);
      setTimeout(() => {
        if (outputRef.current) {
          outputRef.current.scrollTop = outputRef.current.scrollHeight;
        }
      }, 20);
    } catch (err) {
      setEntries((prev) => [
        ...prev,
        {
          id: ++seqRef.current,
          cwd,
          command: trimmed,
          stdout: '',
          stderr: err instanceof Error ? err.message : 'Execution failed.',
          exitCode: 1,
          durationMs: 0,
        },
      ]);
    } finally {
      setRunning(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void executeCommand(command);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (history.length === 0) return;
      const nextIdx = Math.min(history.length - 1, historyIdx + 1);
      setHistoryIdx(nextIdx);
      setCommand(history[nextIdx]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (historyIdx <= 0) {
        setHistoryIdx(-1);
        setCommand('');
      } else {
        const nextIdx = historyIdx - 1;
        setHistoryIdx(nextIdx);
        setCommand(history[nextIdx]);
      }
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <TerminalIcon className="h-5 w-5 text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-slate-100">Linux Bash Terminal</h2>
              <p className="font-mono text-xs text-slate-400">
                ~/cloud_home{cwd === '.' ? '' : `/${cwd}`}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setEntries([])}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <Eraser className="h-3.5 w-3.5" />
            <span>Clear Output</span>
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {QUICK_COMMANDS.map((q) => (
            <button
              key={q}
              type="button"
              onClick={() => void executeCommand(q)}
              disabled={running}
              className="rounded-md border border-slate-800 bg-[#0B0F17] px-2.5 py-1 font-mono text-[11px] text-slate-300 transition-colors hover:border-slate-700 hover:text-white disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              {q}
            </button>
          ))}
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#070A10]">
        <div
          ref={outputRef}
          className="h-[420px] overflow-y-auto p-4 font-mono text-xs leading-relaxed text-slate-200"
        >
          {entries.length === 0 ? (
            <p className="text-slate-500">
              Interactive Debian Linux shell ready inside ~/cloud_home. Run any command below or tap a quick command above.
            </p>
          ) : (
            entries.map((entry) => (
              <div key={entry.id} className="mb-4 last:mb-0">
                <div className="flex flex-wrap items-center justify-between gap-2 text-slate-400">
                  <span>
                    <span className="text-emerald-400">linux@nimbus</span>:
                    <span className="text-blue-400">
                      ~{entry.cwd === '.' ? '' : `/${entry.cwd}`}
                    </span>
                    $ <span className="text-slate-100">{entry.command}</span>
                  </span>
                  <span className="text-[11px] text-slate-500 tabular-nums">
                    exit {entry.exitCode ?? 0} · {entry.durationMs}ms
                  </span>
                </div>
                {entry.stdout && (
                  <pre className="mt-1 whitespace-pre-wrap break-words text-slate-200">
                    {entry.stdout}
                  </pre>
                )}
                {entry.stderr && (
                  <pre className="mt-1 whitespace-pre-wrap break-words text-red-400">
                    {entry.stderr}
                  </pre>
                )}
              </div>
            ))
          )}
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex items-center gap-2 border-t border-slate-800 bg-[#131A26] p-3"
        >
          <span className="font-mono text-xs text-emerald-400 shrink-0">
            ~{cwd === '.' ? '' : `/${cwd}`}$
          </span>
          <input
            type="text"
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Enter Linux command (e.g. ls -la, python3 scripts/monitor_service.py)"
            aria-label="Linux terminal command"
            disabled={running}
            className="flex-1 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={running || !command.trim()}
            className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            {running ? 'Running...' : 'Run'}
          </button>
        </form>
      </div>
    </div>
  );
}
