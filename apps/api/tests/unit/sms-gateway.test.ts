import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createSmsGateway,
  SmsGatewayError,
  trackerSetupTexts,
} from "../../src/services/sms-gateway.js";

type Seen = {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
};
let server: Server;
let seen: Seen[] = [];
let status = 202;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : undefined,
      });
      const body =
        req.method === "POST"
          ? { id: "m1", state: "Pending" }
          : { id: "m1", state: "Delivered", states: {} };
      res
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/3rdparty/v1/`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("sms gateway client", () => {
  it("sends one text with basic auth and reads its state", async () => {
    seen = [];
    status = 202;
    const gw = createSmsGateway({ url: base, user: "ABCD", password: "pw" });
    expect(
      await gw.send("+963933111222", "#apn#123456#net.syriatel.com#"),
    ).toEqual({ id: "m1" });
    expect(seen[0]).toMatchObject({
      method: "POST",
      url: "/3rdparty/v1/messages",
      auth: `Basic ${Buffer.from("ABCD:pw").toString("base64")}`,
      body: {
        textMessage: { text: "#apn#123456#net.syriatel.com#" },
        phoneNumbers: ["+963933111222"],
        withDeliveryReport: true,
      },
    });
    status = 200;
    expect(await gw.status("m1")).toEqual({ id: "m1", state: "Delivered" });
    expect(seen[1]).toMatchObject({
      method: "GET",
      url: "/3rdparty/v1/messages/m1",
    });
  });

  it("turns an error answer or an unreachable gateway into SmsGatewayError", async () => {
    status = 401;
    await expect(
      createSmsGateway({ url: base, user: "x", password: "y" }).send(
        "+963933111222",
        "x",
      ),
    ).rejects.toBeInstanceOf(SmsGatewayError);
    await expect(
      createSmsGateway({
        url: "http://127.0.0.1:1",
        user: "x",
        password: "y",
        timeoutMs: 2000,
      }).status("m1"),
    ).rejects.toBeInstanceOf(SmsGatewayError);
  });
});

describe("tracker setup texts", () => {
  it("sets the APN first, then the server address", () => {
    expect(
      trackerSetupTexts({
        password: "123456",
        apn: "net.syriatel.com",
        host: "152.239.114.129",
        port: 5013,
      }),
    ).toEqual([
      { kind: "apn", text: "#apn#123456#net.syriatel.com#" },
      { kind: "server", text: "#IP#123456#152.239.114.129#5013#" },
    ]);
  });
});
