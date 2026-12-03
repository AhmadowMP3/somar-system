/**
 * Client for SMS Gate (an Android phone that sends texts on the platform's behalf, through its
 * cloud relay at api.sms-gate.app or a private server). Used to text GPS trackers their settings.
 */

export class SmsGatewayError extends Error {
  constructor(readonly status: number) {
    super(`sms gateway answered ${status}`);
  }
}

/** Pending → Processed (handed to Android) → Sent (network took it) → Delivered; or Failed / Cancelled. */
export type SmsState =
  | "Pending"
  | "Processed"
  | "Sent"
  | "Delivered"
  | "Failed"
  | "Cancelling"
  | "Cancelled";

export type SmsGateway = {
  send(phone: string, text: string): Promise<{ id: string }>;
  status(id: string): Promise<{ id: string; state: SmsState }>;
};

export function createSmsGateway(opts: {
  url: string;
  user: string;
  password: string;
  timeoutMs?: number;
}): SmsGateway {
  const base = opts.url.replace(/\/+$/, "");
  const authHeader = `Basic ${Buffer.from(`${opts.user}:${opts.password}`).toString("base64")}`;

  const call = async <T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: authHeader,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
    } catch {
      throw new SmsGatewayError(0);
    }
    if (!res.ok) throw new SmsGatewayError(res.status);
    return (await res.json()) as T;
  };

  return {
    async send(phone, text) {
      const r = await call<{ id: string }>("POST", "/messages", {
        textMessage: { text },
        phoneNumbers: [phone],
        withDeliveryReport: true,
        // a setup text that waits longer than this would only confuse a tracker set up again since
        ttl: 3600,
      });
      return { id: r.id };
    },
    async status(id) {
      const r = await call<{ id: string; state: SmsState }>(
        "GET",
        `/messages/${encodeURIComponent(id)}`,
      );
      return { id: r.id, state: r.state };
    },
  };
}

/** The two texts that point an H02 tracker at our Traccar server: APN first, then server address. */
export function trackerSetupTexts(o: {
  password: string;
  apn: string;
  host: string;
  port: number;
}) {
  return [
    { kind: "apn" as const, text: `#apn#${o.password}#${o.apn}#` },
    { kind: "server" as const, text: `#IP#${o.password}#${o.host}#${o.port}#` },
  ];
}
