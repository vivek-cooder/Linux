import { Check, Copy, Globe, Lock, Shield, Trash2, UserPlus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { apiFetch } from '../lib/api';
import { ConfirmModal } from './ConfirmModal';

export interface GateInfo {
  ownerEmail: string | null;
  allowedEmails: string[];
  lockdownMode: boolean;
  updatedAt: string;
  appUrl: string;
}

interface AccessGatePanelProps {
  currentUserEmail: string;
  isOwner: boolean;
  gate: GateInfo;
  onGateChange: (next: GateInfo) => void;
}

export function AccessGatePanel({
  currentUserEmail,
  isOwner,
  gate,
  onGateChange,
}: AccessGatePanelProps) {
  const [newEmail, setNewEmail] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [emailToRemove, setEmailToRemove] = useState<string | null>(null);

  const remoteUrl =
    typeof window !== 'undefined' ? window.location.origin : gate.appUrl;

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(remoteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setFeedback('Copy the URL directly from the field above.');
    }
  };

  const handleAddEmail = async (e: FormEvent) => {
    e.preventDefault();
    if (!newEmail.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{ gate: GateInfo }>('/api/gate/allow', {
        method: 'POST',
        body: JSON.stringify({ email: newEmail.trim() }),
      });
      onGateChange({ ...gate, ...res.gate });
      setFeedback(`Added ${newEmail.trim().toLowerCase()} to authorized devices.`);
      setNewEmail('');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to add email.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleLockdown = async () => {
    setBusy(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await apiFetch<{ gate: GateInfo }>('/api/gate/lockdown', {
        method: 'POST',
        body: JSON.stringify({ lockdownMode: !gate.lockdownMode }),
      });
      onGateChange({ ...gate, ...res.gate });
      setFeedback(
        res.gate.lockdownMode
          ? 'Owner-only lockdown enabled.'
          : 'Allowlist access restored.'
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update lockdown.');
    } finally {
      setBusy(false);
    }
  };

  const confirmRemoveEmail = async () => {
    if (!emailToRemove) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await apiFetch<{ gate: GateInfo }>('/api/gate/allow', {
        method: 'DELETE',
        body: JSON.stringify({ email: emailToRemove }),
      });
      onGateChange({ ...gate, ...res.gate });
      setFeedback(`Revoked access for ${emailToRemove}.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to remove email.');
    } finally {
      setBusy(false);
      setEmailToRemove(null);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Internet Hosting & Any-Device Access */}
      <section className="rounded-xl border border-slate-800 bg-[#131A26] p-6 lg:col-span-6">
        <div className="flex items-center gap-3">
          <Globe className="h-5 w-5 text-blue-400" />
          <div>
            <h2 className="text-base font-semibold text-slate-100">
              Free Public Domain & Any-Device Access
            </h2>
            <p className="text-xs text-slate-400">
              Hosted on a free public HTTPS domain (.run.app) accessible from any phone, tablet, or computer
            </p>
          </div>
        </div>

        <div className="mt-5">
          <label className="block text-xs font-medium text-slate-300">
            Public HTTPS Domain
          </label>
          <div className="mt-2 flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={remoteUrl}
              aria-label="Hosted workstation URL"
              className="flex-1 rounded-lg border border-slate-700 bg-[#0B0F17] px-3.5 py-2 font-mono text-xs text-slate-200 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => void handleCopyUrl()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-500 whitespace-nowrap shrink-0"
            >
              {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copied ? 'Copied' : 'Copy URL'}</span>
            </button>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            Zero domain cost or TLS setup required. Use Publish to make your public link live across all devices while keeping every action gated behind your Google allowlist.
          </p>
        </div>

        <dl className="mt-6 space-y-3 border-t border-slate-800 pt-5 text-xs">
          <div className="flex justify-between gap-4">
            <dt className="text-slate-400">Signed-in Account</dt>
            <dd className="font-mono text-slate-100">{currentUserEmail}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-slate-400">Role</dt>
            <dd className="text-slate-100">{isOwner ? 'Workstation Owner' : 'Authorized User'}</dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-slate-400">Gate Policy</dt>
            <dd className="text-slate-100">
              {gate.lockdownMode ? 'Owner-Only Lockdown' : 'Google Sign-In + Allowlist'}
            </dd>
          </div>
          <div className="flex justify-between gap-4">
            <dt className="text-slate-400">Hosting & SSL</dt>
            <dd className="text-slate-300">Free managed .run.app HTTPS domain</dd>
          </div>
        </dl>
      </section>

      {/* Owner Access Gate & Allowlist */}
      <section className="rounded-xl border border-slate-800 bg-[#131A26] p-6 lg:col-span-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Shield className="h-5 w-5 text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-slate-100">
                Authorized Account Allowlist
              </h2>
              <p className="text-xs text-slate-400">
                Only listed Google accounts can unlock the Linux shell, Chrome, or APIs
              </p>
            </div>
          </div>

          {isOwner && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleToggleLockdown()}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                gate.lockdownMode
                  ? 'border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
                  : 'border-slate-700 bg-slate-800/80 text-slate-200 hover:bg-slate-800'
              }`}
            >
              <Lock className="h-3.5 w-3.5" />
              <span>{gate.lockdownMode ? 'Disable Lockdown' : 'Owner Lockdown'}</span>
            </button>
          )}
        </div>

        {isOwner && (
          <form onSubmit={(e) => void handleAddEmail(e)} className="mt-5 flex gap-2">
            <input
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="teammate@gmail.com"
              aria-label="Allow Google email"
              className="flex-1 rounded-lg border border-slate-700 bg-[#0B0F17] px-3.5 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy || !newEmail.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span>Grant Access</span>
            </button>
          </form>
        )}

        {feedback && <p className="mt-3 text-xs text-emerald-400">{feedback}</p>}
        {errorMsg && <p className="mt-3 text-xs text-red-400">{errorMsg}</p>}

        <div className="mt-4 divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#0B0F17]">
          {gate.allowedEmails.map((email) => {
            const emailIsOwner = email === gate.ownerEmail;
            return (
              <div key={email} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                <div className="min-w-0">
                  <p className="truncate font-mono text-slate-100">{email}</p>
                  <p className="text-[11px] text-slate-400">
                    {emailIsOwner ? 'Primary Owner' : 'Authorized Account'}
                  </p>
                </div>
                {isOwner && !emailIsOwner && (
                  <button
                    type="button"
                    onClick={() => setEmailToRemove(email)}
                    className="rounded p-1.5 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                    aria-label={`Revoke ${email}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <ConfirmModal
        open={Boolean(emailToRemove)}
        title="Revoke Device Access?"
        description={`Remove "${emailToRemove}" from the workstation allowlist? That Google account will immediately lose access across all devices.`}
        confirmLabel="Revoke Access"
        busy={busy}
        onConfirm={() => void confirmRemoveEmail()}
        onCancel={() => setEmailToRemove(null)}
      />
    </div>
  );
}
