import { getIdToken } from './firebase';

function parseJsonSafely<T>(rawText: string): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(rawText) as T };
  } catch {
    return { ok: false };
  }
}

export async function apiFetch<T>(path: string, init?: RequestInit, timeoutMs = 25_000): Promise<T> {
  const token = await getIdToken();
  if (!token) {
    throw new Error('Not signed in.');
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(path, {
      ...init,
      signal: init?.signal || controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init?.headers || {}),
      },
    });

    const rawText = await res.text();
    const parsed = parseJsonSafely<T & { error?: string }>(rawText);

    if (!res.ok) {
      if (parsed.ok && parsed.value?.error) {
        throw new Error(parsed.value.error);
      }
      if (rawText.trimStart().startsWith('<') || res.status === 502 || res.status === 503 || res.status === 504) {
        throw new Error(
          `Server is temporarily busy or restarting (HTTP ${res.status}). Please retry in a moment.`
        );
      }
      throw new Error(`Request failed (${res.status})`);
    }

    if (!parsed.ok) {
      throw new Error(
        'Server returned an HTML response instead of JSON (container may be overloaded or restarting). Please retry.'
      );
    }

    return parsed.value;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('Request timed out. Please try again.');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function apiFetchBinaryUrl(path: string, timeoutMs = 10_000): Promise<string> {
  const token = await getIdToken();
  if (!token) {
    throw new Error('Not signed in.');
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(path, {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      cache: 'no-store',
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`Image request failed (${res.status})`);
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.startsWith('image/')) {
      throw new Error('Unexpected non-image response while streaming viewport.');
    }

    const blob = await res.blob();
    return URL.createObjectURL(blob);
  } finally {
    window.clearTimeout(timer);
  }
}

export async function streamAuthenticatedSse(
  path: string,
  options: {
    signal: AbortSignal;
    onEvent: (event: string, data: string) => void;
  }
): Promise<void> {
  const token = await getIdToken();
  if (!token) {
    throw new Error('Not signed in.');
  }

  const res = await fetch(path, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    },
    cache: 'no-store',
    signal: options.signal,
  });

  if (!res.ok || !res.body) {
    throw new Error(`Stream unavailable (${res.status})`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    throw new Error('Server did not return an event stream.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (!options.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIndex = buffer.indexOf('\n\n');
      while (sepIndex !== -1) {
        const rawBlock = buffer.slice(0, sepIndex);
        buffer = buffer.slice(sepIndex + 2);
        sepIndex = buffer.indexOf('\n\n');

        let eventName = 'message';
        const dataLines: string[] = [];
        for (const line of rawBlock.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          options.onEvent(eventName, dataLines.join('\n'));
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

