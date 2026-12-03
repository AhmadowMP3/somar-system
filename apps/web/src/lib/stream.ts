import { config } from './config';
import { supabase } from './supabase';

export type StreamEvent = { event: string; data: unknown };

/**
 * Reads a Server-Sent Events endpoint of the API with fetch (EventSource cannot send the bearer
 * token). Resolves when the stream ends; rejects on a network or HTTP error. Abort to stop.
 */
export async function readStream(path: string, onEvent: (e: StreamEvent) => void, signal: AbortSignal): Promise<void> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  const res = await fetch(`${config.apiBaseUrl}${path}`, {
    headers: { accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal,
    cache: 'no-store',
  });
  if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value.replace(/\r\n/g, '\n');
    let end = buffer.indexOf('\n\n');
    while (end >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      end = buffer.indexOf('\n\n');
      let event = 'message';
      const lines: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) lines.push(line.slice(5).trimStart());
      }
      if (!lines.length) continue; // comment / heartbeat
      try {
        onEvent({ event, data: JSON.parse(lines.join('\n')) });
      } catch {
        // a malformed block is skipped
      }
    }
  }
}
