import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  fetchImageBytes,
  ImageAddressRefusal,
  isBlockedIp,
  MAX_IMAGE_BYTES,
  type ImageFetchOptions,
} from "./image-fetch.js";

test("isBlockedIp refuses internal addresses, in IPv4, IPv6 and mapped form", () => {
  const blocked =
    "0.0.0.0 10.1.2.3 100.64.0.1 100.127.255.255 127.0.0.1 169.254.169.254 172.16.0.1 172.31.255.255 192.168.1.1 224.0.0.1 255.255.255.255 :: ::1 0:0:0:0:0:0:0:1 fc00::1 fdff::1 fe80::1 fe80::1%eth0 febf::1 ff02::1 ::ffff:127.0.0.1 ::ffff:7f00:1 ::FFFF:a9fe:a9fe ::ffff:nonsense nonsense";
  const open =
    "1.1.1.1 100.63.255.255 100.128.0.1 169.253.0.1 172.15.0.1 172.32.0.1 192.167.0.1 223.255.255.255 2606:4700::1111 fec0::1 ::ffff:8.8.8.8 ::ffff:808:808 ::2";
  expect(blocked.split(" ").filter((address) => !isBlockedIp(address))).toEqual([]);
  expect(open.split(" ").filter(isBlockedIp)).toEqual([]);
});

describe("fetchImageBytes", () => {
  // A local server stands in for a public host: the policy allows 127.0.0.1 and blocks the rest,
  // so ::1 plays the internal address.
  const isBlocked = (address: string) => address !== "127.0.0.1";
  const v4 = { address: "127.0.0.1", family: 4 };
  const v6 = { address: "::1", family: 6 };
  const HOSTS: Record<string, Array<typeof v4>> = {
    "image.invalid": [v4],
    "mixed.invalid": [v4, v6],
    "internal.invalid": [v6],
    "nowhere.invalid": [],
  };
  let hits: http.IncomingMessage[];
  let respond: http.RequestListener;
  let lookups: string[];
  const server = http.createServer((req, res) => {
    hits.push(req);
    respond(req, res);
  });
  let port: number;
  beforeAll(async () => {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });
  beforeEach(() => {
    hits = [];
    lookups = [];
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  const fetchFrom = (host: string, options: ImageFetchOptions = {}) =>
    fetchImageBytes(host.includes("://") ? host : `http://${host}:${port}/logo.png`, {
      isBlocked,
      resolve: async (hostname) => {
        lookups.push(hostname);
        return HOSTS[hostname];
      },
      ...options,
    });
  const failure = (...args: Parameters<typeof fetchFrom>): Promise<Error> =>
    fetchFrom(...args).then(
      () => new Error("It did not fail"),
      (error) => error
    );

  // A second lookup could answer with an internal address (DNS rebinding).
  test("connects to the validated address, naming the original host, without AVIF", async () => {
    respond = (_req, res) => res.end("image-bytes");
    expect((await fetchFrom("image.invalid")).toString()).toBe("image-bytes");
    expect(lookups).toEqual(["image.invalid"]);
    const { host, accept } = hits[0].headers;
    expect(host).toBe(`image.invalid:${port}`);
    expect(accept).toBe("image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.5");
  });

  test("follows redirects, up to five", async () => {
    respond = (req, res) => {
      if (req.url !== "/logo.png") return res.end("final-bytes");
      return res.writeHead(301, { Location: "/final.png" }).end();
    };
    expect((await fetchFrom("image.invalid")).toString()).toBe("final-bytes");
    respond = (_req, res) => res.writeHead(302, { Location: "/logo.png" }).end();
    hits = [];
    expect((await failure("image.invalid")).message).toBe("Image fetch exceeded 5 redirects");
    expect(hits).toHaveLength(6);
  });

  test("refuses internal addresses: any of a host's, a literal, a redirect's, the peer's", async () => {
    respond = (_req, res) =>
      res.writeHead(302, { Location: `http://internal.invalid:${port}/secret` }).end();
    let checks = 0;
    const cases: Array<[string, number, ImageFetchOptions?]> = [
      ["mixed.invalid", 0],
      ["[::1]", 0],
      ["image.invalid", 1],
      // The address passes at validation, then the connected peer doesn't.
      ["image.invalid", 0, { isBlocked: () => ++checks > 1 }],
    ];
    for (const [host, reached, options] of cases) {
      hits = [];
      const error = await failure(host, options);
      expect(error).toBeInstanceOf(ImageAddressRefusal);
      expect(error.message).toBe("Image URL resolves to a blocked internal address");
      if (!options) expect(hits).toHaveLength(reached);
    }
    expect(lookups).not.toContain("::1");
    const scheme = await failure("ftp://example.com/a.png");
    expect(scheme).toBeInstanceOf(ImageAddressRefusal);
    expect(scheme.message).toBe("Image URL must use http or https");
  });

  test("other failures are not address refusals", async () => {
    const tooBig = `Image exceeds ${MAX_IMAGE_BYTES} bytes`;
    const chunk = Buffer.alloc(MAX_IMAGE_BYTES / 2 + 1);
    const cases: Array<[string, http.RequestListener, string?]> = [
      ["Failed to fetch image: 404 Not Found", (_req, res) => res.writeHead(404).end("missing")],
      ["Image redirect missing Location header: 302", (_req, res) => res.writeHead(302).end()],
      [
        tooBig,
        (_req, res) => {
          res.writeHead(200, { "Content-Length": MAX_IMAGE_BYTES + 1 }).write("x");
        },
      ],
      [
        tooBig,
        (_req, res) => {
          res.write(chunk);
          res.end(chunk);
        },
      ],
      ["Image URL hostname did not resolve", () => {}, "nowhere.invalid"],
      [
        "Timed out fetching image after 200ms",
        (_req, res) => {
          res.write("partial");
        },
      ],
    ];
    for (const [message, answer, host = "image.invalid"] of cases) {
      respond = answer;
      const error = await failure(host, { timeoutMs: message.startsWith("Timed") ? 200 : 5_000 });
      expect(error.message).toBe(message);
      expect(error).not.toBeInstanceOf(ImageAddressRefusal);
    }
  });
});
