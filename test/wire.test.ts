import { createServer, get, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { headersOf, pairsOf } from "../src/wire.js";

const COOKIES = ["first=1; Path=/", "second=2; Expires=Wed, 01 Jan 2031 00:00:00 GMT"];

it("hands on every cookie an answer set, each as a header of its own", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, headersOf([{ name: "x-single", value: "one" }, ...COOKIES.map((value) => ({ name: "set-cookie", value }))]));
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const answer = await new Promise<IncomingMessage>((resolve, reject) => get({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, agent: false }, resolve).on("error", reject));
    answer.resume();
    const pairs = pairsOf(answer.headers);
    expect(pairs.filter(({ name }) => name === "set-cookie").map(({ value }) => value)).toEqual(COOKIES);
    expect(pairs).toContainEqual({ name: "x-single", value: "one" });
  } finally {
    await new Promise((closed) => server.close(closed));
  }
});
