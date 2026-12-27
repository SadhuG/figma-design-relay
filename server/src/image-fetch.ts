import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import type { LookupFunction } from "node:net";
import { VERSION } from "./version.js";

export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const NO_ADDRESS = "Image URL hostname did not resolve";

/**
 * A refusal on address-safety grounds: a blocked or internal address, or a scheme the fetch will
 * not use. Callers tell it apart by this class, since such a URL must never be fetched some
 * other way.
 */
export class ImageAddressRefusal extends Error {
  override name = "ImageAddressRefusal";
  constructor(message = "Image URL resolves to a blocked internal address") {
    super(message);
  }
}

/** Overrides for tests. */
export interface ImageFetchOptions {
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
  isBlocked?: (address: string) => boolean;
  /** Deadline for each hop, body included. */
  timeoutMs?: number;
}

const internal = new BlockList();
for (const [subnet, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3],
] as const) {
  internal.addSubnet(subnet, bits, "ipv4");
}
for (const [subnet, bits] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  internal.addSubnet(subnet, bits, "ipv6");
}

/** Whether an address is private, loopback or otherwise internal; one that can't be read is. */
export function isBlockedIp(address: string): boolean {
  const plain = address.replace(/%.*$/, "");
  const version = isIP(plain);
  if (version === 0) return true;
  if (version === 4) return internal.check(plain, "ipv4");
  // An IPv4 address in IPv6 form, which the URL parser writes as ::ffff:7f00:1.
  const { hostname } = new URL(`http://[${plain}]`);
  const mapped = /^\[::ffff:([0-9a-f]+):([0-9a-f]+)\]$/.exec(hostname);
  if (!mapped) return internal.check(plain, "ipv6");
  const [high, low] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return internal.check(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`, "ipv4");
}

/** The validated addresses to connect to; undefined when the hostname is itself an address. */
async function safeAddresses(
  url: URL,
  { resolve, isBlocked }: Required<ImageFetchOptions>
): Promise<LookupAddress[] | undefined> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ImageAddressRefusal("Image URL must use http or https");
  }
  if (!url.hostname) throw new ImageAddressRefusal("Image URL must include a hostname");
  const hostname = url.hostname.replace(/^\[(.*)\]$/, "$1");
  if (isIP(hostname)) {
    if (isBlocked(hostname)) throw new ImageAddressRefusal();
    return undefined;
  }
  const addresses = await resolve(hostname);
  if (addresses.length === 0) throw new Error(NO_ADDRESS);
  if (addresses.some(({ address }) => isBlocked(address))) throw new ImageAddressRefusal();
  return addresses;
}

/** A socket lookup that answers only with already-validated addresses. */
const pinnedLookup =
  (addresses: LookupAddress[]): LookupFunction =>
  (_hostname, { family, all }, callback) => {
    const usable = addresses.filter((a) => (family !== 4 && family !== 6) || a.family === family);
    if (usable.length === 0) {
      callback(Object.assign(new Error(NO_ADDRESS), { code: "ENOTFOUND" }), "", 0);
    } else if (all) callback(null, usable);
    else callback(null, usable[0].address, usable[0].family);
  };

/**
 * Sends one GET that can only connect to the validated addresses. `fetch` would resolve the
 * hostname again, so a DNS answer that changes after validation (DNS rebinding) could reach an
 * internal address. The URL still supplies the Host header and the TLS server name, and the
 * connected peer is checked as well.
 */
function requestPinned(
  url: URL,
  addresses: LookupAddress[] | undefined,
  isBlocked: (address: string) => boolean,
  signal: AbortSignal
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === "https:" ? https : http).request(url, {
      // A fresh socket per hop: a pooled one may have been opened for another answer.
      agent: false,
      signal,
      headers: {
        Accept: "image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.5",
        "Accept-Encoding": "identity",
        "User-Agent": `figma-design-relay/${VERSION}`,
      },
      ...(addresses && { lookup: pinnedLookup(addresses) }),
    });
    const refused = (peer: string | undefined): boolean => {
      // A dual-stack socket reports an IPv4 peer as ::ffff:1.2.3.4.
      const blocked = !peer || isBlocked(peer.replace(/^::ffff:(?=[\d.]+$)/i, ""));
      if (blocked) req.destroy(new ImageAddressRefusal());
      return blocked;
    };
    req.on("socket", (socket) => socket.once("connect", () => refused(socket.remoteAddress)));
    req.on("response", (resp) => {
      if (refused(resp.socket.remoteAddress)) resp.destroy();
      else resolve(resp);
    });
    req.on("error", reject);
    req.end();
  });
}

/** One hop: the image's bytes, or the address a redirect names. */
async function readResponse(resp: http.IncomingMessage, url: URL): Promise<Buffer | URL> {
  const { statusCode: status = 0, statusMessage = "", headers } = resp;
  if (status >= 300 && status < 400) {
    if (headers.location) return new URL(headers.location, url);
    throw new Error(`Image redirect missing Location header: ${status}`);
  }
  if (status < 200 || status > 299) {
    throw new Error(`Failed to fetch image: ${status} ${statusMessage}`.trimEnd());
  }
  const announced = Number(headers["content-length"] ?? 0);
  if (!Number.isFinite(announced) || announced < 0) {
    throw new Error("Invalid image Content-Length header");
  }
  const chunks: Buffer[] = [];
  let total = announced;
  const check = () => {
    if (total > MAX_IMAGE_BYTES) throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} bytes`);
  };
  check();
  total = 0;
  for await (const chunk of resp) {
    total += chunk.length;
    check();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

/** Fetch image bytes from a public http(s) URL, with address, redirect, size and time limits. */
export async function fetchImageBytes(
  source: string,
  options: ImageFetchOptions = {}
): Promise<Buffer> {
  const {
    resolve = (hostname) => lookup(hostname, { all: true, verbatim: true }),
    isBlocked = isBlockedIp,
    timeoutMs = 15_000,
  } = options;
  let url = new URL(source);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const addresses = await safeAddresses(url, { resolve, isBlocked, timeoutMs });
    const signal = AbortSignal.timeout(timeoutMs);
    let resp: http.IncomingMessage | undefined;
    try {
      resp = await requestPinned(url, addresses, isBlocked, signal);
      const answer = await readResponse(resp, url);
      if (!(answer instanceof URL)) return answer;
      url = answer;
    } catch (err) {
      throw signal.aborted ? new Error(`Timed out fetching image after ${timeoutMs}ms`) : err;
    } finally {
      resp?.destroy();
    }
  }
  throw new Error(`Image fetch exceeded ${MAX_REDIRECTS} redirects`);
}
