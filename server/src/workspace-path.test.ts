import { beforeAll, describe, expect, test } from "bun:test";
import * as real from "node:fs/promises";
import path from "node:path";
import { tempDir } from "./testing/harness.js";
import { readWorkspaceFile, resolveWorkspacePath, type WorkspaceFs } from "./workspace-path.js";

const root = tempDir();
const outside = tempDir();
beforeAll(async () => {
  await real.mkdir(root.file("..icons"));
  await real.writeFile(root.file("..icons/a.txt"), "0123456789");
  await real.writeFile(root.file("b.txt"), "0123456789");
  // Windows file ids are too long for a number, so two files can share one: the time tells them apart.
  await real.utimes(root.file("b.txt"), 1, 1);
  await real.writeFile(outside.file("secret.txt"), "secret");
  // A junction is the directory link Windows allows without a privilege.
  await real.symlink(outside.path, root.file("linked"), "junction");
  await real.symlink(path.join(outside.path, "gone"), root.file("dangling"), "junction");
});

describe("resolveWorkspacePath", () => {
  test("accepts paths inside, existing or not, and names that start with dots", async () => {
    for (const input of ["..icons/a.txt", "new/folder/x.png"]) {
      const target = path.join(root.path, input);
      expect(await resolveWorkspacePath(root.path, input, "file")).toBe(target);
    }
  });

  test("refuses paths outside, by .., absolute path or link, and dangling links", async () => {
    const escapes = ["../x", outside.file("x"), "linked/x", "linked/new/x"];
    for (const input of escapes) {
      await expect(resolveWorkspacePath(root.path, input, "file")).rejects.toThrow(
        /^file resolves outside the MCP server working directory .*Choose a path inside/
      );
    }
    await expect(resolveWorkspacePath(root.path, "dangling/x", "file")).rejects.toThrow(
      /unresolved symbolic link/
    );
  });
});

describe("readWorkspaceFile", () => {
  const read = (input: string, options: { fs?: WorkspaceFs; headBytes?: number; max?: number }) =>
    readWorkspaceFile(root.path, input, {
      ...options,
      maxBytes: options.max ?? 10,
      refusals: {
        outside: (base) => `outside ${base}`,
        notFound: "not found",
        notFile: "not a file",
        tooBig: (size) => `too big: ${size}`,
        changed: (when) => `changed while ${when}`,
      },
    });

  test("reads a file up to the limit, or only its head", async () => {
    const whole = await read("..icons/a.txt", {});
    expect(Buffer.from(whole.bytes).toString()).toBe("0123456789");
    const head = await read("..icons/a.txt", { headBytes: 4 });
    expect(Buffer.from(head.bytes).toString()).toBe("0123");
    expect(head.size).toBe(10);
  });

  test("refuses what it can't or mustn't read", async () => {
    await expect(read("nope.txt", {})).rejects.toThrow("not found");
    await expect(read("..icons", {})).rejects.toThrow("not a file");
    await expect(read("b.txt", { max: 9 })).rejects.toThrow("too big: 10");
    for (const input of ["../x", outside.file("secret.txt"), "linked/secret.txt"]) {
      await expect(read(input, {})).rejects.toThrow(`outside ${root.path}`);
    }
  });

  /** The real filesystem, with a step's answer changed. `reads` counts bytes asked for. */
  function altered(change: {
    realpath?: (call: number, resolved: string) => string;
    read?: (buffer: Uint8Array, offset: number, length: number) => number;
  }) {
    const seen = { asked: 0, closed: 0 };
    let resolutions = 0;
    const fs: WorkspaceFs = {
      stat: (target) => real.stat(target),
      async realpath(target) {
        const resolved = await real.realpath(target);
        return change.realpath?.(++resolutions, resolved) ?? resolved;
      },
      async open(target) {
        const handle = await real.open(target);
        return {
          stat: () => handle.stat(),
          async read(buffer, offset, length, position) {
            seen.asked += length;
            if (change.read) return { bytesRead: change.read(buffer, offset, length) };
            return handle.read(buffer, offset, length, position);
          },
          close: () => (seen.closed++, handle.close()),
        };
      },
    };
    return { fs, seen };
  }

  test("a file swapped after the open is refused before it is read", async () => {
    // The root and the file are resolved before the open; the third is the check after it.
    const { fs, seen } = altered({
      realpath: (call, resolved) => (call === 3 ? root.file("b.txt") : resolved),
    });
    await expect(read("..icons/a.txt", { fs })).rejects.toThrow("changed while opened");
    expect(seen).toEqual({ asked: 0, closed: 1 });
  });

  test("a file swapped or grown during the read is refused, with the read bounded", async () => {
    const swapped = altered({
      realpath: (call, resolved) => (call === 4 ? root.file("b.txt") : resolved),
    });
    await expect(read("..icons/a.txt", { fs: swapped.fs })).rejects.toThrow("changed while read");
    const endless = altered({ read: (_buffer, _offset, length) => length });
    await expect(read("b.txt", { fs: endless.fs })).rejects.toThrow("changed while read");
    expect(endless.seen).toEqual({ asked: 11, closed: 1 });
  });
});
