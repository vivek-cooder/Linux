import { Lock, Server, ShieldCheck } from 'lucide-react';
import { useState } from 'react';

interface LoginGateProps {
  onSignIn: () => Promise<void>;
  errorMessage: string | null;
  deniedEmail?: string | null;
  onSignOutDenied?: () => Promise<void>;
}

export function LoginGate({
  onSignIn,
  errorMessage,
  deniedEmail,
  onSignOutDenied,
}: LoginGateProps) {
  const [signingIn, setSigningIn] = useState(false);
  const [imageBroken, setImageBroken] = useState(false);

  const handleClick = async () => {
    setSigningIn(true);
    try {
      await onSignIn();
    } finally {
      setSigningIn(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      <header className="flex items-center justify-between gap-8 border-b border-slate-800/80 px-6 py-4">
        <span className="text-lg font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
          NimbusLinux
        </span>
        <nav className="hidden md:flex items-center gap-6 text-sm text-slate-400">
          <span className="whitespace-nowrap shrink-0">Debian Linux Host</span>
          <span className="whitespace-nowrap shrink-0">Remote Chrome</span>
          <span className="whitespace-nowrap shrink-0">Script Runner</span>
          <span className="whitespace-nowrap shrink-0">Google Drive Sync</span>
        </nav>
        <div className="flex items-center gap-2 text-xs font-medium text-slate-300 whitespace-nowrap shrink-0">
          <Lock className="h-4 w-4 text-blue-400" />
          <span>Gated Access</span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 items-center px-6 py-10">
        <div className="grid w-full grid-cols-1 overflow-hidden rounded-2xl border border-slate-800 bg-[#131A26] lg:grid-cols-12 items-stretch">
          <section className="flex flex-col justify-between p-8 sm:p-10 lg:col-span-6">
            <div>
              <div className="flex items-center gap-2 text-xs font-medium text-slate-400">
                <ShieldCheck className="h-4 w-4 text-blue-400" />
                <span>Authenticated Remote Workstation</span>
                <span aria-hidden="true">·</span>
                <span>Any Device</span>
              </div>

              <h1 className="mt-5 text-3xl font-semibold tracking-tight text-slate-100 sm:text-4xl [text-wrap:balance]">
                Your cloud Linux computer, browser, and Drive storage.
              </h1>

              <p className="mt-4 max-w-lg text-sm leading-relaxed text-slate-300">
                Sign in with your authorized Google account to unlock the Linux shell, run persistent background scripts, control a live headless Chrome browser, and sync files to Google Drive.
              </p>

              <dl className="mt-8 space-y-4 border-t border-slate-800 pt-6 text-sm">
                <div className="flex items-start gap-3">
                  <Server className="mt-0.5 h-4 w-4 shrink-0 text-blue-400" />
                  <div>
                    <dt className="font-medium text-slate-200">Persistent Linux Runtime & Chrome</dt>
                    <dd className="mt-0.5 text-xs text-slate-400">
                      Run Python, Bash, or Node.js automation alongside an interactive Chromium browser.
                    </dd>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-blue-400" />
                  <div>
                    <dt className="font-medium text-slate-200">Allowlist-Gated Access & Drive Storage</dt>
                    <dd className="mt-0.5 text-xs text-slate-400">
                      Every route and remote action is verified against your Google identity and Drive folder.
                    </dd>
                  </div>
                </div>
              </dl>
            </div>

            <div className="mt-8 border-t border-slate-800 pt-6">
              {errorMessage && (
                <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3.5 text-xs leading-relaxed text-red-200">
                  <p className="font-medium text-red-100">Access Notice</p>
                  <p className="mt-1">{errorMessage}</p>
                  {errorMessage.includes('auth/unauthorized-domain') && typeof window !== 'undefined' && (
                    <div className="mt-2.5 space-y-2 border-t border-red-500/20 pt-2.5 text-red-100/90">
                      {window.location.hostname === '0.0.0.0' || window.location.hostname === '127.0.0.1' ? (
                        <a
                          href={`${window.location.protocol}//localhost${window.location.port ? `:${window.location.port}` : ''}${window.location.pathname}`}
                          className="inline-block rounded bg-white/15 px-2.5 py-1 text-xs font-medium text-white hover:bg-white/25"
                        >
                          Open via http://localhost{window.location.port ? `:${window.location.port}` : ''} instead
                        </a>
                      ) : (
                        <p>
                          Add <code className="rounded bg-black/30 px-1 py-0.5">{window.location.hostname}</code> under Firebase Console → Authentication → Settings → Authorized domains.
                        </p>
                      )}
                    </div>
                  )}
                  {deniedEmail && onSignOutDenied && (
                    <button
                      type="button"
                      onClick={() => void onSignOutDenied()}
                      className="mt-2.5 text-xs font-medium text-white underline underline-offset-4 hover:text-red-100"
                    >
                      Sign out of {deniedEmail} and switch account
                    </button>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => void handleClick()}
                disabled={signingIn}
                className="gsi-material-button w-full sm:w-auto"
              >
                <div className="gsi-material-button-content-wrapper">
                  <div className="gsi-material-button-icon">
                    <svg
                      version="1.1"
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 48 48"
                      style={{ display: 'block' }}
                    >
                      <path
                        fill="#EA4335"
                        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                      />
                      <path
                        fill="#4285F4"
                        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                      />
                      <path
                        fill="#34A853"
                        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                      />
                    </svg>
                  </div>
                  <span className="gsi-material-button-contents">
                    {signingIn ? 'Verifying Google Access...' : 'Sign in with Google'}
                  </span>
                </div>
              </button>
              <p className="mt-3 text-xs text-slate-400">
                Requests permission to access your dedicated NimbusLinux folder in Google Drive.
              </p>
            </div>
          </section>

          <div className="relative min-h-[280px] border-t border-slate-800 bg-[#0F172A] lg:col-span-6 lg:border-t-0 lg:border-l">
            {!imageBroken ? (
              <img
                src="/src/assets/images/workstation_backdrop_1796960054652.jpg"
                alt="Cloud Linux workstation hardware and terminal display"
                referrerPolicy="no-referrer"
                onError={() => setImageBroken(true)}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-slate-900 via-[#0F172A] to-blue-950/40 p-8">
                <Server className="h-16 w-16 text-slate-600" />
              </div>
            )}
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#0B0F17]/85 via-[#0B0F17]/20 to-transparent" />
            <div className="absolute right-6 bottom-6 left-6">
              <p className="text-xs font-medium text-slate-300">
                Debian 12 Linux Container · Headless Chromium · Google Drive Storage
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
