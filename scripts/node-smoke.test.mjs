import { describe, expect, test } from "bun:test";
import { jsonRpcProblems, readHeader, splitLines, tinyGif } from "./node-smoke.mjs";

describe("node-smoke helpers", () => {
  test("splitLines drops blank lines and CRs", () => {
    expect(splitLines('{"a":1}\r\n\r\n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
  });

  test("JSON-RPC lines pass", () => {
    const lines = [
      '{"jsonrpc":"2.0","id":1,"result":{}}',
      '{"jsonrpc":"2.0","method":"notifications/message","params":{}}',
    ];
    expect(jsonRpcProblems(lines)).toEqual([]);
  });

  test("a stray log line is named", () => {
    const problems = jsonRpcProblems(['{"jsonrpc":"2.0","id":1,"result":{}}', "LEAK-TO-STDOUT"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not JSON: LEAK-TO-STDOUT");
  });

  test("JSON that is not a JSON-RPC 2.0 message is named", () => {
    expect(jsonRpcProblems(['{"id":1}', "[1]", "null", '"text"'])).toHaveLength(4);
  });

  test("readHeader reads PNG, lossy and lossless WebP, and refuses other bytes", () => {
    const png = new Uint8Array(33);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(readHeader(png)).toEqual({ format: "png", width: 640, height: 480 });

    const webp = (kind, write) => {
      const b = new Uint8Array(40);
      b.set(Buffer.from("RIFF"), 0);
      b.set(Buffer.from("WEBP"), 8);
      b.set(Buffer.from(kind), 12);
      write(new DataView(b.buffer), b);
      return b;
    };
    const lossy = webp("VP8 ", (v) => {
      v.setUint16(26, 600, true);
      v.setUint16(28, 400, true);
    });
    expect(readHeader(lossy)).toEqual({ format: "webp", width: 600, height: 400 });
    const lossless = webp("VP8L", (v) => v.setUint32(21, 599 | (399 << 14), true));
    expect(readHeader(lossless)).toEqual({ format: "webp", width: 600, height: 400 });
    const extended = webp("VP8X", (_v, b) => {
      b.set([0x57, 0x02, 0x00], 24); // 599
      b.set([0x8f, 0x01, 0x00], 27); // 399
    });
    expect(readHeader(extended)).toEqual({ format: "webp", width: 600, height: 400 });

    expect(readHeader(new Uint8Array(40))).toBeUndefined();
  });

  test("tinyGif starts with the GIF89a signature and carries its size", () => {
    const gif = tinyGif(7, 5);
    expect(Buffer.from(gif.subarray(0, 6)).toString()).toBe("GIF89a");
    expect([gif[6], gif[8]]).toEqual([7, 5]);
  });
});
