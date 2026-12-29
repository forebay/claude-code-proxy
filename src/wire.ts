import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { Pair } from "./services.js";

/** The body did not fit under the limit C set; the rest of it is still unread. */
export class BodyTooLarge extends Error {}

/** One pair for each value, so a `set-cookie` sent more than once stays as many cookies. */
export function pairsOf(headers: IncomingHttpHeaders): Pair[] {
  return Object.entries(headers).flatMap(([name, value]) => [value ?? []].flat().map((one) => ({ name, value: one })));
}

/** The headers as `node:http` takes them, every value of a name given more than once kept in order. */
export function headersOf(pairs: readonly Pair[]): Record<string, string | string[]> {
  const given = new Map<string, { readonly name: string; readonly values: string[] }>();
  for (const { name, value } of pairs) {
    const key = name.toLowerCase();
    const header = given.get(key) ?? { name, values: [] };
    header.values.push(value);
    given.set(key, header);
  }
  return Object.fromEntries([...given.values()].map(({ name, values }) => [name, values.length === 1 ? values[0]! : values]));
}

/** The whole body, refused with BodyTooLarge as soon as it is known to pass `maxBytes`. */
export function bodyOf(incoming: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (Number(incoming.headers["content-length"] ?? 0) > maxBytes) {
      reject(new BodyTooLarge());
      return;
    }
    const chunks: Buffer[] = [];
    let received = 0;
    const keep = (chunk: Buffer): void => {
      received += chunk.length;
      if (received > maxBytes) {
        incoming.off("data", keep);
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    };
    incoming.on("data", keep);
    incoming.on("error", reject);
    incoming.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

/** Sends a whole reply with the status and headers C answered; a reply after bytes already went out ends the connection. */
export function writeBody(response: ServerResponse, status: number, headers: readonly Pair[], bytes: Uint8Array | string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, headersOf(headers));
  response.end(bytes);
}

/**
 * @implNote The rest of the body is read and dropped first, since closing over unread data resets the connection and
 * loses the reply; the connection is then closed rather than kept for another request, since this one was refused.
 */
export function drainedUnread(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("connection", "close");
  if (incoming.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    incoming.once("end", () => resolve());
    incoming.once("error", () => resolve());
    incoming.resume();
  });
}

/** @implNote `close` on the response fires both when it finished and when the client went away; only the second aborts. */
export function disconnectSignal(response: ServerResponse): AbortSignal {
  const controller = new AbortController();
  response.once("close", () => {
    if (!response.writableFinished) controller.abort();
  });
  return controller.signal;
}
