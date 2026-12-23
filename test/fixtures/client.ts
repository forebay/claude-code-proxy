import { request } from "node:http";

export interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

export interface Sent {
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  /** Asks without the secret of the session, as another program does. */
  readonly isStranger?: boolean;
}

const entries = new Map<number, () => string>();

/** Has every request to `port` begin with the secret `entry` answers, as a session's windows send it. */
export function askedWith(port: number, entry: () => string): void {
  entries.set(port, entry);
}

/** The path as a window of the session asks for it, or as it is for a stranger's. */
function pathOf(port: number, { path, isStranger }: Sent): string {
  const entry = entries.get(port);
  return isStranger === true || path === "/health" || entry === undefined ? path : `/${entry()}${path}`;
}

/** One real HTTP request to the proxy on `port`, its whole answer read. */
export function sent(port: number, what: Sent): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, method: what.method ?? "POST", path: pathOf(port, what), headers: { "content-type": "application/json", ...what.headers } },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8") }));
        incoming.on("error", reject);
      },
    );
    outgoing.on("error", reject);
    outgoing.end(what.body);
  });
}

/** Sends `what` and goes away once the first bytes of the answer arrived, answering when it has. */
export function abandonedAfterFirstBytes(port: number, what: Sent): Promise<void> {
  return new Promise((resolve) => {
    const outgoing = request(
      { host: "127.0.0.1", port, method: what.method ?? "POST", path: pathOf(port, what), headers: { "content-type": "application/json", ...what.headers } },
      (incoming) => incoming.once("data", () => outgoing.destroy()),
    );
    outgoing.on("error", () => undefined);
    outgoing.on("close", () => resolve());
    outgoing.end(what.body);
  });
}

export interface Pending {
  /** Goes away before any answer arrived, answering once the connection closed. */
  abandon(): Promise<void>;
}

/** Sends `what` and holds the request open until it is abandoned. */
export function pending(port: number, what: Sent): Pending {
  const outgoing = request({ host: "127.0.0.1", port, method: what.method ?? "POST", path: pathOf(port, what), headers: { "content-type": "application/json", ...what.headers } });
  const closed = new Promise<void>((resolve) => outgoing.on("close", () => resolve()));
  outgoing.on("error", () => undefined);
  outgoing.end(what.body);
  return {
    abandon() {
      outgoing.destroy();
      return closed;
    },
  };
}
