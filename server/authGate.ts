import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

export interface VerifiedUser {
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  isOwner: boolean;
}

export interface GateConfig {
  ownerEmail: string | null;
  allowedEmails: string[];
  lockdownMode: boolean;
  updatedAt: string;
}

export interface AuthenticatedRequest extends Request {
  workstationUser?: VerifiedUser;
}

interface CachedTokenEntry {
  uid: string;
  email: string;
  displayName: string;
  photoUrl: string;
  expiresAt: number;
}

const ROOT_DIR = process.cwd();
const GATE_FILE = path.join(ROOT_DIR, '.workstation-gate.json');
const FIREBASE_CONFIG_FILE = path.join(ROOT_DIR, 'firebase-applet-config.json');

const tokenCache = new Map<string, CachedTokenEntry>();

function readFirebaseApiKey(): string {
  try {
    const raw = fs.readFileSync(FIREBASE_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw) as { apiKey?: string };
    return parsed.apiKey || '';
  } catch {
    return '';
  }
}

function getEnvAllowlist(): string[] {
  const raw = process.env.ALLOWED_EMAILS || '';
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0 && item.includes('@'));
}

export function loadGateConfig(): GateConfig {
  try {
    if (fs.existsSync(GATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(GATE_FILE, 'utf8')) as Partial<GateConfig>;
      return {
        ownerEmail: parsed.ownerEmail ? parsed.ownerEmail.toLowerCase() : null,
        allowedEmails: Array.isArray(parsed.allowedEmails)
          ? parsed.allowedEmails.map((e) => e.toLowerCase())
          : [],
        lockdownMode: Boolean(parsed.lockdownMode),
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
    }
  } catch {
    // Fall through to default gate config
  }
  return {
    ownerEmail: null,
    allowedEmails: [],
    lockdownMode: false,
    updatedAt: new Date().toISOString(),
  };
}

function saveGateConfig(config: GateConfig): void {
  fs.writeFileSync(GATE_FILE, JSON.stringify(config, null, 2), 'utf8');
}

export async function verifyFirebaseIdToken(idToken: string): Promise<Omit<VerifiedUser, 'isOwner'> | null> {
  if (!idToken || idToken.length < 20) {
    return null;
  }

  const cached = tokenCache.get(idToken);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      uid: cached.uid,
      email: cached.email,
      displayName: cached.displayName,
      photoUrl: cached.photoUrl,
    };
  }

  const apiKey = readFirebaseApiKey();
  if (!apiKey) {
    return null;
  }

  try {
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(10_000),
      }
    );

    if (!resp.ok) {
      tokenCache.delete(idToken);
      return null;
    }

    const data = (await resp.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        displayName?: string;
        photoUrl?: string;
      }>;
    };

    const account = data.users?.[0];
    if (!account || !account.localId || !account.email || account.emailVerified === false) {
      return null;
    }

    const normalizedEmail = account.email.toLowerCase();
    const entry: CachedTokenEntry = {
      uid: account.localId,
      email: normalizedEmail,
      displayName: account.displayName || normalizedEmail.split('@')[0],
      photoUrl: account.photoUrl || '',
      expiresAt: Date.now() + 60_000,
    };
    tokenCache.set(idToken, entry);

    if (tokenCache.size > 200) {
      const now = Date.now();
      for (const [k, v] of tokenCache.entries()) {
        if (v.expiresAt <= now) {
          tokenCache.delete(k);
        }
      }
    }

    return {
      uid: entry.uid,
      email: entry.email,
      displayName: entry.displayName,
      photoUrl: entry.photoUrl,
    };
  } catch {
    return null;
  }
}

export function evaluateGateAccess(email: string): {
  authorized: boolean;
  isOwner: boolean;
  reason?: string;
  config: GateConfig;
  envAllowlist: string[];
} {
  const normalized = email.toLowerCase();
  const envAllowlist = getEnvAllowlist();
  let config = loadGateConfig();

  // First-run owner claim when no env allowlist is configured and no owner has claimed yet
  if (!config.ownerEmail) {
    if (envAllowlist.length === 0 || envAllowlist.includes(normalized)) {
      config = {
        ownerEmail: normalized,
        allowedEmails: Array.from(new Set([...config.allowedEmails, normalized])),
        lockdownMode: false,
        updatedAt: new Date().toISOString(),
      };
      saveGateConfig(config);
    }
  }

  const effectiveOwner = envAllowlist.length > 0 ? envAllowlist[0] : config.ownerEmail;
  const isOwner = normalized === config.ownerEmail || normalized === effectiveOwner;
  const combinedAllowlist = new Set<string>([...envAllowlist, ...config.allowedEmails]);
  if (config.ownerEmail) {
    combinedAllowlist.add(config.ownerEmail);
  }

  if (config.lockdownMode && !isOwner) {
    return {
      authorized: false,
      isOwner: false,
      reason: 'Workstation is currently in owner-only lockdown mode.',
      config,
      envAllowlist,
    };
  }

  if (!combinedAllowlist.has(normalized)) {
    return {
      authorized: false,
      isOwner: false,
      reason: 'This Google account is not on the authorized workstation allowlist.',
      config,
      envAllowlist,
    };
  }

  return {
    authorized: true,
    isOwner,
    config,
    envAllowlist,
  };
}

export async function requireWorkstationAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Sign in with Google to access this workstation.' });
    return;
  }

  const idToken = authHeader.slice('Bearer '.length).trim();
  const verified = await verifyFirebaseIdToken(idToken);
  if (!verified) {
    res.status(401).json({ error: 'Session expired or invalid token. Please sign in again.' });
    return;
  }

  const gateCheck = evaluateGateAccess(verified.email);
  if (!gateCheck.authorized) {
    res.status(403).json({
      error: gateCheck.reason || 'Access denied by workstation gate.',
      email: verified.email,
    });
    return;
  }

  req.workstationUser = {
    ...verified,
    isOwner: gateCheck.isOwner,
  };
  next();
}

export function addAllowedEmail(requesterEmail: string, targetEmail: string): GateConfig {
  const gateCheck = evaluateGateAccess(requesterEmail);
  if (!gateCheck.isOwner) {
    throw new Error('Only the workstation owner can modify the access allowlist.');
  }
  const clean = targetEmail.trim().toLowerCase();
  if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    throw new Error('Please enter a valid email address.');
  }

  const config = loadGateConfig();
  config.allowedEmails = Array.from(new Set([...config.allowedEmails, clean]));
  config.updatedAt = new Date().toISOString();
  saveGateConfig(config);
  return config;
}

export function removeAllowedEmail(requesterEmail: string, targetEmail: string): GateConfig {
  const gateCheck = evaluateGateAccess(requesterEmail);
  if (!gateCheck.isOwner) {
    throw new Error('Only the workstation owner can modify the access allowlist.');
  }
  const clean = targetEmail.trim().toLowerCase();
  const config = loadGateConfig();
  if (clean === config.ownerEmail) {
    throw new Error('Cannot remove the workstation owner from the allowlist.');
  }
  config.allowedEmails = config.allowedEmails.filter((e) => e !== clean);
  config.updatedAt = new Date().toISOString();
  saveGateConfig(config);
  return config;
}

export function setLockdownMode(requesterEmail: string, lockdown: boolean): GateConfig {
  const gateCheck = evaluateGateAccess(requesterEmail);
  if (!gateCheck.isOwner) {
    throw new Error('Only the workstation owner can change lockdown mode.');
  }
  const config = loadGateConfig();
  config.lockdownMode = Boolean(lockdown);
  config.updatedAt = new Date().toISOString();
  saveGateConfig(config);
  return config;
}
