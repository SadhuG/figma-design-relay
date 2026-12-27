import { describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sameFileSender } from "./same-file.js";
import { callTool, errorOf, fakeNode, jsonOf, tempDir, textOf } from "./testing/harness.js";
import { replaceWorkspaceFile } from "./workspace-path.js";

const BRAND = { fileKey: "k-brand", fileName: "Brand Kit", session: "s1" };
type Answer = object | Error;

/** Sends one request after another over answers given in turn; an Error is thrown. */
async function batch(answers: Answer[], ...pin: [string?, boolean?, string?]) {
  const routed: object[] = [];
  const sender = sameFileSender(
    async (type, _ids, _params, fileKey, options) => {
      routed.push({ fileKey, ...options });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return { type, requestId: "r", ...answer };
    },
    ...pin
  );
  const errors: string[] = [];
  for (const id of ["1:1", "1:2"]) {
    errors.push(await errorOf(sender.sendWithParams("get_screenshot", [id])));
  }
  return { routed, errors, notice: sender.notice };
}
const PINNED = { fileKey: "k-brand", exact: true, session: "s1" };

describe("a tool's requests stay on the file and session that answered the first", () => {
  test("its answer or its error names them; only the first request may be forgiven", async () => {
    const failed = Object.assign(new Error("Export refused"), BRAND);
    for (const first of [{ ...BRAND, notice: "Used another." }, failed]) {
      const { routed, errors, notice } = await batch([first, BRAND], "stale");
      expect(routed).toEqual([{ fileKey: "stale" }, PINNED]);
      expect(errors).toEqual([first === failed ? "Export refused" : "", ""]);
      expect(notice).toBe(first === failed ? undefined : "Used another.");
    }
  });

  test("the first can be exact too, or held to a session from the start", async () => {
    const exact = await batch([BRAND, BRAND], "k-brand", true);
    expect(exact.routed).toEqual([{ fileKey: "k-brand", exact: true }, PINNED]);
    const held = await batch([BRAND, BRAND], "k-brand", true, "s1");
    expect(held.routed).toEqual([PINNED, PINNED]);
  });

  // An older leader ignores the pin, and may answer from a copy.
  test("an answer from another key or session is refused", async () => {
    for (const other of [{ session: "s-copy" }, { fileKey: "k-other" }]) {
      const { errors } = await batch([BRAND, { ...BRAND, ...other }], "k-brand");
      expect(errors[1]).toContain("not the plugin session");
    }
  });

  test("when the first names neither, the rest are not sent", async () => {
    const noSession = { ...BRAND, session: undefined };
    for (const [first, why] of [
      [new Error('No plugin connected for fileKey "stale".'), 'No plugin connected for fileKey "s'],
      [{}, "did not say which file answered the first request"],
      [noSession, "did not say which plugin session of k-brand answered"],
      [Object.assign(new Error("Plugin disconnected"), noSession), "plugin session of k-brand"],
    ] as const) {
      const { routed, errors } = await batch([first], "stale");
      expect(routed).toHaveLength(1);
      expect(errors[1]).toStartWith("Not sent: ");
      expect(errors[1]).toContain(why);
    }
  });
});

describe("save_screenshots", () => {
  const dir = tempDir({ chdir: true });
  const exported = {
    nodeId: "1:1",
    nodeName: "Icon",
    base64: "bmV3",
    width: 10,
    height: 10,
  };
  const save = async (items: object[], args: object = {}, answer: object = {}) => {
    const node = fakeNode(() => ({ data: { exports: [exported] }, ...BRAND, ...answer }));
    const all = items.map((item) => ({ nodeId: "1:1", ...item }));
    const result = await callTool(node, "save_screenshots", { items: all, ...args });
    return { result, saved: jsonOf(result), sent: node.sent };
  };

  test("each item becomes a new file, in the format asked for or named", async () => {
    const { saved, sent, result } = await save(
      [
        { outputPath: "..icons/one.png", scale: 3 },
        { outputPath: "two.svg" },
        { outputPath: "three", clip: false },
        { outputPath: "four.jpeg", format: "JPG" },
      ],
      { scale: 2, clip: true },
      { notice: "Used another." }
    );
    expect(saved).toMatchObject({ total: 4, succeeded: 4, failed: 0, hasErrors: false });
    expect(saved.results[0]).toEqual({
      ...{ index: 0, nodeId: "1:1", nodeName: "Icon", outputPath: dir.file("..icons/one.png") },
      ...{ format: "PNG", width: 10, height: 10, bytesWritten: 3, success: true },
    });
    expect(await readFile(dir.file("..icons/one.png"), "utf8")).toBe("new");
    expect(sent.map(({ params }) => params)).toEqual([
      { format: "PNG", scale: 3, clip: true },
      { format: "SVG", scale: 2, clip: true },
      { format: "PNG", scale: 2, clip: false },
      { format: "JPG", scale: 2, clip: true },
    ]);
    // Said once, however many exports carried it.
    expect(textOf(result).match(/Used another\./g)).toHaveLength(1);
  });

  test("a failed item is reported, and the rest go on", async () => {
    const items = [
      { outputPath: path.join(tmpdir(), "elsewhere.png") },
      { outputPath: "clash.png", format: "JPG" },
      { outputPath: "once.png" },
      { outputPath: "once.png" },
    ];
    const { saved, sent } = await save(items);
    expect(saved).toMatchObject({ succeeded: 1, failed: 3, hasErrors: true });
    const errors = saved.results.map(({ error }: { error?: string }) => error ?? "");
    expect(errors[0]).toContain("inside");
    expect(errors[1]).toBe("format JPG conflicts with outputPath extension (PNG)");
    expect(errors[3]).toBe(
      `File already exists at outputPath: ${dir.file("once.png")}. Pass overwrite: true to replace it.`
    );
    expect(sent).toHaveLength(2);
    for (const [answer, error] of [
      [{ error: "Export refused" }, "Export refused"],
      [{ data: null }, "Invalid screenshot response from plugin"],
      [{ data: { exports: [] } }, "No screenshot export returned by plugin"],
      [{ data: { exports: [{}] } }, "Malformed screenshot export payload"],
    ] as const) {
      const { saved } = await save([{ outputPath: "never.png" }], {}, answer);
      expect(saved.results[0]).toMatchObject({ success: false, error });
    }
  });

  // It writes files from the answers, so a supplied key is never forgiven.
  test("a supplied key is exact from the first export on", async () => {
    const items = [{ outputPath: "a.png" }, { outputPath: "b.png" }];
    const { sent } = await save(items, { fileKey: "k-brand" });
    expect(sent.map(({ fileKey, options }) => [fileKey, options?.exact])).toEqual([
      ["k-brand", true],
      ["k-brand", true],
    ]);
    const omitted = await save(items);
    expect(omitted.sent.map(({ options }) => options?.exact)).toEqual([undefined, true]);
  });
});

describe("replacing a file", () => {
  const dir = tempDir({ chdir: true });
  const outside = tempDir();
  const replace = (file: string) =>
    replaceWorkspaceFile(dir.path, dir.file(file), Buffer.from("new"));

  test("needs overwrite: true, never takes a folder, and leaves nothing beside it", async () => {
    await writeFile(dir.file("icon.png"), "old");
    await mkdir(dir.file("folder.png"));
    const node = fakeNode(() => ({
      data: { exports: [{ nodeId: "1:1", nodeName: "I", base64: "bmV3", width: 1, height: 1 }] },
      ...BRAND,
    }));
    const save = async (outputPath: string, overwrite?: boolean) => {
      const items = [{ nodeId: "1:1", outputPath, overwrite }];
      return jsonOf(await callTool(node, "save_screenshots", { items })).results[0];
    };
    expect((await save("icon.png")).error).toContain("Pass overwrite: true");
    expect(await readFile(dir.file("icon.png"), "utf8")).toBe("old");
    expect((await save("icon.png", true)).success).toBe(true);
    expect(await readFile(dir.file("icon.png"), "utf8")).toBe("new");
    expect((await save("folder.png", true)).error).toContain("is a folder");
    expect((await readdir(dir.path)).sort()).toEqual(["folder.png", "icon.png"]);
  });

  // What a folder swap leaves behind when it lands after the caller's last path check.
  test("is refused in a folder swapped for an outside link, keeping the file there", async () => {
    await writeFile(outside.file("icon.png"), "private");
    await symlink(outside.path, dir.file("out"), "junction");
    expect(await errorOf(replace("out/icon.png"))).toContain("outside");
    expect(await readFile(outside.file("icon.png"), "utf8")).toBe("private");
    expect(await readdir(outside.path)).toEqual(["icon.png"]);
  });

  test("works for a name near the length limit", async () => {
    const name = `${"a".repeat(220)}.png`;
    await writeFile(dir.file(name), "old");
    await replace(name);
    expect(await readFile(dir.file(name), "utf8")).toBe("new");
  });

  test.skipIf(process.platform === "win32")("keeps the file's permissions", async () => {
    await writeFile(dir.file("mine.png"), "old", { mode: 0o600 });
    await replace("mine.png");
    expect((await stat(dir.file("mine.png"))).mode & 0o777).toBe(0o600);
  });
});
