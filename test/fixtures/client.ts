import { request } from "node:http";

export interface Answer {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

export interface Sent {
  readonly method?: string;
  readonly path: string;
  /** A list is sent as one line of the request for each of its values. */
  readonly headers?: Record<string, string | string[]>;
  readonly body?: string;
  /** Asks without the secret of the session, as another program does. */
  readonly isStranger?: boolean;
  /** The address the window was started for, the session's own when left out, null for a window that names none. */
  readonly address?: string | null;
}

/** What a session has its windows send: its secret and the address the user's own login may go to. */
interface Entry {
  readonly secret: () => string;
  readonly address: string;
}

const entries = new Map<number, Entry>();

/** Has every request to `port` begin with the secret `secret` answers and name `address`, as a session's windows send it. */
export function askedWith(port: number, secret: () => string, address: string): void {
  entries.set(port, { secret, address });
}

/** The path as a window of the session asks for it, or as it is for a stranger's. */
function pathOf(port: number, { path, isStranger }: Sent): string {
  const entry = entries.get(port);
  return isStranger === true || path === "/health" || entry === undefined ? path : `/${entry.secret()}${path}`;
}

function headersOf(port: number, { headers, isStranger, address = entries.get(port)?.address }: Sent): Record<string, string | string[]> {
  const named: Record<string, string> = isStranger === true || typeof address !== "string" ? {} : { "x-claude-code-proxy-upstream": address };
  return { "content-type": "application/json", ...named, ...headers };
}

/** One real HTTP request to the proxy on `port`, its whole answer read. */
export function sent(port: number, what: Sent): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { host: "127.0.0.1", port, method: what.method ?? "POST", path: pathOf(port, what), headers: headersOf(port, what) },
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
      { host: "127.0.0.1", port, method: what.method ?? "POST", path: pathOf(port, what), headers: headersOf(port, what) },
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
  const outgoing = request({ host: "127.0.0.1", port, method: what.method ?? "POST", path: pathOf(port, what), headers: headersOf(port, what) });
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
