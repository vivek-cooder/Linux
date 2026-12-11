import {
  Cloud,
  CloudDownload,
  CloudUpload,
  Folder,
  FolderPlus,
  HardDrive,
  RefreshCw,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { apiFetch } from '../lib/api';
import {
  createDriveFolder,
  deleteDriveFile,
  downloadDriveFileBase64,
  getDriveStorageQuota,
  listDriveFiles,
  uploadBase64ToDrive,
  type DriveFileItem,
  type DriveQuotaInfo,
} from '../lib/driveClient';
import { ConfirmModal } from './ConfirmModal';

interface WorkspaceEntry {
  name: string;
  relativePath: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
}

interface DriveStoragePanelProps {
  driveToken: string | null;
  driveRootId: string | null;
  onReconnectDrive: () => Promise<void>;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, idx)).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function DriveStoragePanel({
  driveToken,
  driveRootId,
  onReconnectDrive,
}: DriveStoragePanelProps) {
  const [driveFiles, setDriveFiles] = useState<DriveFileItem[]>([]);
  const [quota, setQuota] = useState<DriveQuotaInfo | null>(null);
  const [driveSearch, setDriveSearch] = useState('');
  const [currentDriveFolder, setCurrentDriveFolder] = useState<string | null>(driveRootId);
  const [folderBreadcrumb, setFolderBreadcrumb] = useState<Array<{ id: string; name: string }>>([]);
  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);

  const [localDir, setLocalDir] = useState('');
  const [localFiles, setLocalFiles] = useState<WorkspaceEntry[]>([]);

  const [loadingDrive, setLoadingDrive] = useState(false);
  const [busyAction, setBusyAction] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [pendingDelete, setPendingDelete] = useState<{
    source: 'drive' | 'local';
    idOrPath: string;
    label: string;
  } | null>(null);

  useEffect(() => {
    if (driveRootId && !currentDriveFolder) {
      setCurrentDriveFolder(driveRootId);
      setFolderBreadcrumb([{ id: driveRootId, name: 'NimbusLinux-Storage' }]);
    }
  }, [driveRootId, currentDriveFolder]);

  const refreshLocalFiles = useCallback(async (dir = localDir) => {
    try {
      const res = await apiFetch<{ dir: string; entries: WorkspaceEntry[] }>(
        `/api/files?dir=${encodeURIComponent(dir)}`
      );
      setLocalFiles(res.entries);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to list Linux files.');
    }
  }, [localDir]);

  const refreshDrive = useCallback(async () => {
    if (!driveToken || !currentDriveFolder) return;
    setLoadingDrive(true);
    setErrorMsg(null);
    try {
      const [files, quotaInfo] = await Promise.all([
        listDriveFiles(driveToken, currentDriveFolder, driveSearch),
        getDriveStorageQuota(driveToken),
      ]);
      setDriveFiles(files);
      setQuota(quotaInfo);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load Google Drive files.');
    } finally {
      setLoadingDrive(false);
    }
  }, [currentDriveFolder, driveSearch, driveToken]);

  useEffect(() => {
    void refreshLocalFiles(localDir);
  }, [localDir, refreshLocalFiles]);

  useEffect(() => {
    void refreshDrive();
  }, [refreshDrive]);

  const handleUploadFromDevice = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !driveToken || !currentDriveFolder) return;
    setBusyAction(true);
    setErrorMsg(null);
    setFeedback(null);

    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let binary = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }

      await uploadBase64ToDrive(driveToken, {
        name: file.name,
        contentBase64: btoa(binary),
        mimeType: file.type || 'application/octet-stream',
        parentId: currentDriveFolder,
      });
      setFeedback(`Uploaded "${file.name}" to Google Drive.`);
      await refreshDrive();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusyAction(false);
      e.target.value = '';
    }
  };

  const handleCreateDriveFolder = async (e: FormEvent) => {
    e.preventDefault();
    if (!driveToken || !currentDriveFolder || !newFolderName.trim()) return;
    setBusyAction(true);
    setErrorMsg(null);
    try {
      await createDriveFolder(driveToken, newFolderName.trim(), currentDriveFolder);
      setNewFolderName('');
      setShowNewFolder(false);
      await refreshDrive();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to create folder.');
    } finally {
      setBusyAction(false);
    }
  };

  const handlePullDriveToLinux = async (item: DriveFileItem) => {
    if (!driveToken) return;
    setBusyAction(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const base64 = await downloadDriveFileBase64(driveToken, item.id);
      const targetDir = /\.(py|sh|js|mjs)$/i.test(item.name) ? 'scripts' : 'downloads';
      await apiFetch('/api/files/write', {
        method: 'POST',
        body: JSON.stringify({
          path: `${targetDir}/${item.name}`,
          content: base64,
          encoding: 'base64',
        }),
      });
      setFeedback(`Downloaded "${item.name}" into ~/cloud_home/${targetDir}/`);
      await refreshLocalFiles(localDir);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to pull file into Linux.');
    } finally {
      setBusyAction(false);
    }
  };

  const handlePushLinuxToDrive = async (entry: WorkspaceEntry) => {
    if (!driveToken || !currentDriveFolder) {
      void onReconnectDrive();
      return;
    }
    setBusyAction(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const readRes = await apiFetch<{
        file: { contentBase64: string; relativePath: string };
      }>(`/api/files/read?path=${encodeURIComponent(entry.relativePath)}`);
      const mime = entry.name.endsWith('.png')
        ? 'image/png'
        : entry.name.endsWith('.jpg')
          ? 'image/jpeg'
          : 'text/plain';
      await uploadBase64ToDrive(driveToken, {
        name: entry.name,
        contentBase64: readRes.file.contentBase64,
        mimeType: mime,
        parentId: currentDriveFolder,
      });
      setFeedback(`Synced "${entry.name}" to Google Drive.`);
      await refreshDrive();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to push file to Google Drive.');
    } finally {
      setBusyAction(false);
    }
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setBusyAction(true);
    setErrorMsg(null);
    try {
      if (pendingDelete.source === 'drive') {
        if (!driveToken) throw new Error('Reconnect Google Drive first.');
        await deleteDriveFile(driveToken, pendingDelete.idOrPath);
        setFeedback(`Deleted "${pendingDelete.label}" from Google Drive.`);
        await refreshDrive();
      } else {
        await apiFetch('/api/files', {
          method: 'DELETE',
          body: JSON.stringify({ path: pendingDelete.idOrPath }),
        });
        setFeedback(`Deleted "${pendingDelete.label}" from Linux workspace.`);
        await refreshLocalFiles(localDir);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Delete operation failed.');
    } finally {
      setBusyAction(false);
      setPendingDelete(null);
    }
  };

  const quotaPct =
    quota && quota.limitBytes > 0
      ? Math.min(100, Math.round((quota.usageBytes / quota.limitBytes) * 100))
      : 0;

  return (
    <div className="flex flex-col gap-4">
      {/* Quota & Connection Banner */}
      <div className="rounded-xl border border-slate-800 bg-[#131A26] p-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Cloud className="h-5 w-5 text-blue-400" />
            <div>
              <h2 className="text-base font-semibold text-slate-100">
                Google Drive Cloud Storage
              </h2>
              <p className="text-xs text-slate-400">
                Persistent storage synced with your ~/cloud_home Linux filesystem
              </p>
            </div>
          </div>

          {quota && (
            <div className="min-w-[220px]">
              <div className="flex justify-between text-xs text-slate-300 tabular-nums">
                <span>Drive Storage</span>
                <span>
                  {formatBytes(quota.usageBytes)} / {formatBytes(quota.limitBytes)} ({quotaPct}%)
                </span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-blue-500 transition-all"
                  style={{ width: `${quotaPct}%` }}
                />
              </div>
            </div>
          )}
        </div>

        {feedback && <p className="mt-3 text-xs text-emerald-400">{feedback}</p>}
        {errorMsg && <p className="mt-3 text-xs text-red-400">{errorMsg}</p>}
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        {/* Google Drive Pane */}
        <section className="rounded-xl border border-slate-800 bg-[#131A26] p-4 lg:col-span-7">
          {!driveToken ? (
            <div className="flex min-h-[280px] flex-col items-center justify-center p-6 text-center">
              <Cloud className="h-10 w-10 text-slate-500" />
              <p className="mt-3 text-sm font-medium text-slate-200">
                Reconnect Google Drive Session
              </p>
              <p className="mt-1 max-w-sm text-xs text-slate-400">
                For security, Drive access tokens live strictly in browser memory. Re-authorize once to browse, upload, and sync Drive files.
              </p>
              <button
                type="button"
                onClick={() => void onReconnectDrive()}
                className="mt-4 rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-500 whitespace-nowrap shrink-0"
              >
                Connect Google Drive
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {folderBreadcrumb.map((crumb, index) => (
                    <button
                      key={crumb.id}
                      type="button"
                      onClick={() => {
                        setCurrentDriveFolder(crumb.id);
                        setFolderBreadcrumb((prev) => prev.slice(0, index + 1));
                      }}
                      className="font-medium text-slate-300 hover:text-white"
                    >
                      {index > 0 ? '/ ' : ''}
                      {crumb.name}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowNewFolder((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span>Folder</span>
                  </button>

                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 whitespace-nowrap shrink-0">
                    <Upload className="h-3.5 w-3.5" />
                    <span>Upload File</span>
                    <input
                      type="file"
                      className="sr-only"
                      onChange={(e) => void handleUploadFromDevice(e)}
                    />
                  </label>

                  <button
                    type="button"
                    onClick={() => void refreshDrive()}
                    className="rounded-lg border border-slate-700 bg-slate-800/80 p-1.5 text-slate-300 hover:bg-slate-800"
                    aria-label="Refresh Google Drive"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingDrive ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </div>

              <div className="mt-3 flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute top-2.5 left-3 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="text"
                    value={driveSearch}
                    onChange={(e) => setDriveSearch(e.target.value)}
                    placeholder="Filter Drive files..."
                    aria-label="Filter Google Drive files"
                    className="w-full rounded-lg border border-slate-800 bg-[#0B0F17] py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              {showNewFolder && (
                <form onSubmit={(e) => void handleCreateDriveFolder(e)} className="mt-3 flex gap-2">
                  <input
                    type="text"
                    value={newFolderName}
                    onChange={(e) => setNewFolderName(e.target.value)}
                    placeholder="New folder name"
                    className="flex-1 rounded-lg border border-slate-700 bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={busyAction}
                    className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                  >
                    Create
                  </button>
                </form>
              )}

              <div className="mt-3 overflow-x-auto rounded-lg border border-slate-800 bg-[#0B0F17]">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-slate-400">
                    <tr>
                      <th className="px-3 py-2.5 font-medium">Name</th>
                      <th className="px-3 py-2.5 text-right font-medium">Size</th>
                      <th className="px-3 py-2.5 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {driveFiles.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="px-3 py-8 text-center text-slate-500">
                          {loadingDrive
                            ? 'Loading Google Drive...'
                            : 'This Drive folder is empty. Upload files or sync scripts and browser captures.'}
                        </td>
                      </tr>
                    ) : (
                      driveFiles.map((item) => {
                        const isFolder = item.mimeType === 'application/vnd.google-apps.folder';
                        return (
                          <tr key={item.id} className="hover:bg-slate-800/40">
                            <td className="px-3 py-2.5">
                              {isFolder ? (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCurrentDriveFolder(item.id);
                                    setFolderBreadcrumb((prev) => [
                                      ...prev,
                                      { id: item.id, name: item.name },
                                    ]);
                                  }}
                                  className="inline-flex items-center gap-2 font-medium text-blue-300 hover:underline"
                                >
                                  <Folder className="h-3.5 w-3.5" />
                                  <span>{item.name}</span>
                                </button>
                              ) : (
                                <span className="font-mono text-slate-100">{item.name}</span>
                              )}
                            </td>
                            <td className="px-3 py-2.5 text-right font-mono text-slate-400 tabular-nums">
                              {isFolder ? '-' : formatBytes(Number(item.size || 0))}
                            </td>
                            <td className="px-3 py-2.5 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                {!isFolder && (
                                  <button
                                    type="button"
                                    disabled={busyAction}
                                    onClick={() => void handlePullDriveToLinux(item)}
                                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                                    title="Download into Linux workspace"
                                  >
                                    <CloudDownload className="h-3 w-3" />
                                    <span>Pull to Linux</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={busyAction}
                                  onClick={() =>
                                    setPendingDelete({
                                      source: 'drive',
                                      idOrPath: item.id,
                                      label: item.name,
                                    })
                                  }
                                  className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                                  aria-label={`Delete ${item.name} from Google Drive`}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>

        {/* Local Linux Workspace Pane */}
        <section className="rounded-xl border border-slate-800 bg-[#131A26] p-4 lg:col-span-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <HardDrive className="h-4 w-4 text-slate-400" />
              <h3 className="text-sm font-semibold text-slate-100">
                Linux Workspace ({localDir ? `~/${localDir}` : '~/cloud_home'})
              </h3>
            </div>
            {localDir && (
              <button
                type="button"
                onClick={() => {
                  const parts = localDir.split('/').filter(Boolean);
                  parts.pop();
                  setLocalDir(parts.join('/'));
                }}
                className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
              >
                Up
              </button>
            )}
          </div>

          <div className="mt-3 overflow-x-auto rounded-lg border border-slate-800 bg-[#0B0F17]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="px-3 py-2.5 font-medium">Entry</th>
                  <th className="px-3 py-2.5 text-right font-medium">Size</th>
                  <th className="px-3 py-2.5 text-right font-medium">Sync</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {localFiles.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="px-3 py-8 text-center text-slate-500">
                      Directory is empty.
                    </td>
                  </tr>
                ) : (
                  localFiles.map((entry) => (
                    <tr key={entry.relativePath} className="hover:bg-slate-800/40">
                      <td className="px-3 py-2.5">
                        {entry.isDirectory ? (
                          <button
                            type="button"
                            onClick={() => setLocalDir(entry.relativePath)}
                            className="inline-flex items-center gap-2 font-medium text-blue-300 hover:underline"
                          >
                            <Folder className="h-3.5 w-3.5" />
                            <span>{entry.name}/</span>
                          </button>
                        ) : (
                          <span className="font-mono text-slate-100">{entry.name}</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono text-slate-400 tabular-nums">
                        {entry.isDirectory ? '-' : formatBytes(entry.size)}
                      </td>
                      <td className="px-3 py-2.5 text-right">
                        {!entry.isDirectory && (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => void handlePushLinuxToDrive(entry)}
                              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                              title="Upload to Google Drive"
                            >
                              <CloudUpload className="h-3 w-3" />
                              <span>Push</span>
                            </button>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() =>
                                setPendingDelete({
                                  source: 'local',
                                  idOrPath: entry.relativePath,
                                  label: entry.name,
                                })
                              }
                              className="rounded p-1 text-slate-400 hover:bg-red-500/15 hover:text-red-400"
                              aria-label={`Delete ${entry.name} from Linux workspace`}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      <ConfirmModal
        open={Boolean(pendingDelete)}
        title={
          pendingDelete?.source === 'drive'
            ? 'Delete File from Google Drive?'
            : 'Delete File from Linux Workspace?'
        }
        description={
          pendingDelete?.source === 'drive'
            ? `Are you sure you want to delete "${pendingDelete.label}" from your Google Drive storage? This action removes the item from your Drive folder.`
            : `Are you sure you want to permanently delete "${pendingDelete?.label}" from ~/cloud_home?`
        }
        confirmLabel="Confirm Delete"
        busy={busyAction}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
