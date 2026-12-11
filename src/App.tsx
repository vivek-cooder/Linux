import {
  Activity,
  Cloud,
  Cpu,
  FileCode2,
  Globe,
  HardDrive,
  LogOut,
  Server,
  Shield,
  Terminal,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { AccessGatePanel, type GateInfo } from './components/AccessGatePanel';
import { ChromeConsole, type ChromeStatus } from './components/ChromeConsole';
import { DriveStoragePanel } from './components/DriveStoragePanel';
import { LinuxTerminal } from './components/LinuxTerminal';
import { LoginGate } from './components/LoginGate';
import { ScriptRunner } from './components/ScriptRunner';
import { apiFetch } from './lib/api';
import { ensureWorkspaceFolder } from './lib/driveClient';
import { getAccessToken, googleSignIn, initAuth, logout } from './lib/firebase';

type ActiveTab = 'chrome' | 'scripts' | 'terminal' | 'drive' | 'gate';

interface SystemStats {
  distro: string;
  kernel: string;
  arch: string;
  hostname: string;
  cpuCores: number;
  loadAvg: number[];
  uptimeSeconds: number;
  memory: {
    totalMb: number;
    usedMb: number;
    freeMb: number;
    usedPercent: number;
  };
  disk: {
    totalGb: number;
    freeGb: number;
  };
  runningJobs: number;
}

interface VerifiedSessionUser {
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  isOwner: boolean;
}

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

export default function App() {
  const [authLoading, setAuthLoading] = useState(true);
  const [sessionUser, setSessionUser] = useState<VerifiedSessionUser | null>(null);
  const [gateInfo, setGateInfo] = useState<GateInfo | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [deniedEmail, setDeniedEmail] = useState<string | null>(null);

  const [driveToken, setDriveToken] = useState<string | null>(null);
  const [driveRootId, setDriveRootId] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('chrome');
  const [stats, setStats] = useState<SystemStats | null>(null);
  const [chromeStatus, setChromeStatus] = useState<ChromeStatus | null>(null);
  const [runningJobsCount, setRunningJobsCount] = useState<number>(0);

  const initDriveFolder = useCallback(async (token: string | null) => {
    if (!token) return;
    try {
      const folderId = await ensureWorkspaceFolder(token);
      setDriveRootId(folderId);
    } catch {
      // User can reconnect in Drive tab if token expired
    }
  }, []);

  const verifyBackendSession = useCallback(
    async (tokenOverride?: string | null, fallbackEmail?: string | null) => {
      try {
        const res = await apiFetch<{ user: VerifiedSessionUser; gate: GateInfo }>(
          '/api/auth/session',
          undefined,
          45_000
        );
        setSessionUser(res.user);
        setGateInfo(res.gate);
        setAuthError(null);
        setDeniedEmail(null);
        const token = tokenOverride ?? getAccessToken();
        if (token) {
          setDriveToken(token);
          void initDriveFolder(token);
        }
      } catch (err) {
        setSessionUser(null);
        setGateInfo(null);
        setDeniedEmail(fallbackEmail ?? null);
        setAuthError(
          err instanceof Error ? err.message : 'Unable to verify workstation access.'
        );
      } finally {
        setAuthLoading(false);
      }
    },
    [initDriveFolder]
  );

  useEffect(() => {
    const unsubscribe = initAuth(
      (user, existingToken) => {
        void verifyBackendSession(existingToken, user.email);
      },
      () => {
        setSessionUser(null);
        setGateInfo(null);
        setDriveToken(null);
        setDriveRootId(null);
        setAuthLoading(false);
      }
    );
    return () => unsubscribe();
  }, [verifyBackendSession]);

  const refreshTelemetry = useCallback(async () => {
    if (!sessionUser) return;
    try {
      const res = await apiFetch<{ stats: SystemStats; chrome: ChromeStatus }>(
        '/api/system/stats'
      );
      setStats(res.stats);
      setChromeStatus(res.chrome);
      setRunningJobsCount(res.stats.runningJobs);
    } catch {
      // Ignore transient poll errors
    }
  }, [sessionUser]);

  useEffect(() => {
    if (!sessionUser) return;
    void refreshTelemetry();
    const timer = setInterval(() => {
      if (!document.hidden) {
        void refreshTelemetry();
      }
    }, 15_000);
    return () => clearInterval(timer);
  }, [sessionUser, refreshTelemetry]);

  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setDeniedEmail(null);
    try {
      const result = await googleSignIn();
      setDriveToken(result.accessToken);
      await verifyBackendSession(result.accessToken, result.user.email);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google sign-in failed.');
    }
  };

  const handleReconnectDrive = async () => {
    try {
      const result = await googleSignIn();
      setDriveToken(result.accessToken);
      await initDriveFolder(result.accessToken);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Drive reconnect failed.');
    }
  };

  const handleSignOut = async () => {
    await logout();
    setSessionUser(null);
    setGateInfo(null);
    setDriveToken(null);
    setDriveRootId(null);
    setAuthError(null);
    setDeniedEmail(null);
  };

  if (authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0B0F17] text-slate-300">
        <div className="flex items-center gap-3 text-sm">
          <Server className="h-5 w-5 text-blue-400" />
          <span>Verifying cloud workstation session...</span>
        </div>
      </div>
    );
  }

  if (!sessionUser || !gateInfo) {
    return (
      <LoginGate
        onSignIn={handleGoogleSignIn}
        errorMessage={authError}
        deniedEmail={deniedEmail}
        onSignOutDenied={handleSignOut}
      />
    );
  }

  const navItems: Array<{ id: ActiveTab; label: string; icon: typeof Globe }> = [
    { id: 'chrome', label: 'Remote Chrome', icon: Globe },
    { id: 'scripts', label: 'Scripts', icon: FileCode2 },
    { id: 'terminal', label: 'Terminal', icon: Terminal },
    { id: 'drive', label: 'Drive Storage', icon: Cloud },
    { id: 'gate', label: 'Access Gate', icon: Shield },
  ];

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 flex items-center justify-between gap-8 border-b border-slate-800/90 bg-[#0B0F17]/95 px-4 py-3.5 backdrop-blur-sm sm:px-6">
        <a
          href="#top"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab('chrome');
          }}
          className="text-lg font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
        >
          NimbusLinux
        </a>

        <nav
          aria-label="Workstation sections"
          className="hidden md:flex items-center gap-6 text-sm font-medium"
        >
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`border-b-2 py-1 transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'border-blue-500 text-slate-100'
                    : 'border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() => void handleSignOut()}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800/70 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 whitespace-nowrap shrink-0"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Mobile & Tablet Navigation Bar */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-slate-800 bg-[#131A26] px-4 py-2 md:hidden">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                active
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Main Container */}
      <main className="mx-auto flex w-full max-w-[1400px] flex-1 flex-col gap-5 px-4 py-5 sm:px-6">
        {/* Linux Host Overview Strip */}
        <section
          aria-label="Linux host metrics"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
        >
          <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Linux Host</span>
              <Server className="h-4 w-4 text-slate-500" />
            </div>
            <p className="mt-2 truncate text-sm font-semibold text-slate-100">
              {stats?.distro || 'Debian GNU/Linux'}
            </p>
            <p className="mt-1 text-xs text-slate-400 tabular-nums">
              {stats?.arch || 'x86_64'} · Uptime {stats ? formatUptime(stats.uptimeSeconds) : '-'}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Memory & CPU</span>
              <Cpu className="h-4 w-4 text-slate-500" />
            </div>
            <p className="mt-2 text-sm font-semibold text-slate-100 tabular-nums">
              {stats ? `${stats.memory.usedMb} / ${stats.memory.totalMb} MB` : 'Loading...'}
            </p>
            <p className="mt-1 text-xs text-slate-400 tabular-nums">
              {stats ? `${stats.cpuCores} cores · Load ${stats.loadAvg[0]}` : '-'}
            </p>
          </div>

          <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Chrome & Scripts</span>
              <Activity className="h-4 w-4 text-slate-500" />
            </div>
            <p className="mt-2 text-sm font-semibold text-slate-100">
              {chromeStatus?.running ? 'Chrome Active' : 'Chrome Idle'}
            </p>
            <p className="mt-1 text-xs text-slate-400 tabular-nums">
              {runningJobsCount} background script{runningJobsCount === 1 ? '' : 's'} running
            </p>
          </div>

          <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Drive & Gate</span>
              <HardDrive className="h-4 w-4 text-slate-500" />
            </div>
            <p className="mt-2 truncate text-sm font-semibold text-slate-100">
              {driveToken ? 'Google Drive Connected' : 'Drive Reconnect Needed'}
            </p>
            <p className="mt-1 truncate text-xs text-slate-400">
              {sessionUser.email}
            </p>
          </div>
        </section>

        {/* Active View */}
        {activeTab === 'chrome' && (
          <ChromeConsole
            driveToken={driveToken}
            driveRootId={driveRootId}
            onStatusChange={setChromeStatus}
            onNeedDriveToken={() => setActiveTab('drive')}
          />
        )}

        {activeTab === 'scripts' && (
          <ScriptRunner
            driveToken={driveToken}
            driveRootId={driveRootId}
            onNeedDriveToken={() => setActiveTab('drive')}
            onJobsUpdate={setRunningJobsCount}
          />
        )}

        {activeTab === 'terminal' && <LinuxTerminal />}

        {activeTab === 'drive' && (
          <DriveStoragePanel
            driveToken={driveToken}
            driveRootId={driveRootId}
            onReconnectDrive={handleReconnectDrive}
          />
        )}

        {activeTab === 'gate' && (
          <AccessGatePanel
            currentUserEmail={sessionUser.email}
            isOwner={sessionUser.isOwner}
            gate={gateInfo}
            onGateChange={setGateInfo}
          />
        )}
      </main>
    </div>
  );
}
