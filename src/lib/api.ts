import { getIdToken } from './firebase';

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getIdToken();
  if (!token) {
    throw new Error('Not signed in.');
  }

  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(init?.headers || {}),
    },
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errBody.error || `Request failed (${res.status})`);
  }

  return (await res.json()) as T;
}

export async function apiFetchBinaryUrl(path: string): Promise<string> {
  const token = await getIdToken();
  if (!token) {
    throw new Error('Not signed in.');
  }

  const res = await fetch(path, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
    cache: 'no-store',
  });

  if (!res.ok) {
    throw new Error(`Image request failed (${res.status})`);
  }

  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
