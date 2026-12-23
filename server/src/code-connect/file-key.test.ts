import { describe, expect, test } from "bun:test";
import { isSessionKey } from "../types.js";
import { answeringScope, codeConnectFilter } from "./file-key.js";

const RELAY = "relay-mhx2k3-ab12cd34";
const SECOND = `${RELAY}-w1a2b`;
const SESSION = "unsaved-mfx2k8q1-a1b2c3d4";
const URL_KEY = "ZyXwVuTsRqPoNmLkJiHgFe";
const file = (fileKey: string, fileName: string) => ({ fileKey, fileName });
const web = file("WebKeyWebKeyWebKeyWeb1", "Web");
const other = file("OooooooooooooooooooooO", "Other");
const index = (...keys: string[]) => ({ mappings: keys.map((fileKey) => ({ fileKey })) });

describe("codeConnectFilter", () => {
  const filter = (
    asked: string | undefined,
    files: Array<typeof web>,
    { mapped = [] as string[], departed = [] as string[] } = {}
  ) => codeConnectFilter(asked, files, index(...mapped), new Set(departed));

  test("no filter uses the only connected file's real key", () => {
    expect(filter(undefined, [web])).toEqual({ key: web.fileKey });
    expect(filter(undefined, [web, other]).key).toBeUndefined();
    for (const key of [RELAY, SECOND, SESSION]) {
      expect(filter(undefined, [file(key, "D")])).toEqual({ key: undefined });
    }
  });

  test("a key wins in order: used by the mappings, connected, departed, then a name", () => {
    expect(filter(" AbC ", [web], { mapped: ["AbC"] })).toEqual({ key: "AbC" });
    expect(filter(web.fileKey, [other, web])).toEqual({ key: web.fileKey });
    // Another open file is displayed under the closed file's key.
    const named = file(other.fileKey, URL_KEY);
    expect(filter(URL_KEY, [named], { departed: [URL_KEY] })).toEqual({ key: URL_KEY });
    expect(filter(URL_KEY, [named])).toEqual({ key: other.fileKey });
    expect(filter(` ${URL_KEY} `, [web, other])).toEqual({ key: URL_KEY });
    expect(filter("stale", [web])).toEqual({ key: web.fileKey });
  });

  test("a name matches exactly as shown first, then loosely; a tie or a stranger is no match", () => {
    const exact = file(web.fileKey, "Components");
    const spaced = file(other.fileKey, " components ");
    expect(filter("Components", [exact, spaced])).toEqual({ key: exact.fileKey });
    expect(filter(" components ", [exact, spaced])).toEqual({ key: spaced.fileKey });
    expect(filter("COMPONENTS", [exact, spaced])).toEqual({ status: "no-match" });
    expect(filter("nope", [exact, spaced])).toEqual({ status: "no-match" });
    // Names that look like the relay's session keys.
    for (const name of ["unsaved-template-v2", "unsaved-draft"]) {
      expect(filter(name, [file(web.fileKey, name), other])).toEqual({ key: web.fileKey });
    }
  });

  test("a file known only by a relay-made key asks for the key in its URL", () => {
    for (const key of [RELAY, SECOND, SESSION]) {
      const draft = file(key, "Draft");
      const wanted = { status: "needs-url-key", file: draft };
      expect(filter(` ${key} `, [draft, web], { mapped: [key] })).toEqual(wanted);
      expect(filter("Draft", [draft, web])).toEqual(wanted);
      expect(filter("stale", [draft])).toEqual(wanted);
    }
  });

  test("a relay-made key that isn't open never scopes to another open file", () => {
    for (const key of [RELAY, SECOND, SESSION, `${URL_KEY}-wq7z0`, `${URL_KEY}-wab12-wcd34`]) {
      for (const asked of [key, `  ${key}\t`]) {
        const files = [web];
        // Reserved keys are not names either, even when a file is displayed under one.
        if (key !== SESSION) files.push(file(other.fileKey, asked));
        expect(filter(asked, files)).toEqual({ status: "unknown-session" });
        expect(filter(asked, files, { departed: [key] })).toEqual({ status: "needs-url-key" });
      }
    }
    const impostor = file(other.fileKey, SESSION);
    expect(filter(SESSION, [impostor], { departed: [SESSION] }).key).toBeUndefined();
  });
});

describe("answeringScope", () => {
  const scope = (
    fileKey: string,
    asked: string | undefined,
    { fileName = "Draft", matchedBy = undefined as "name" | "only-file" | undefined } = {},
    ...mapped: string[]
  ) => answeringScope({ fileKey, fileName, matchedBy }, asked, index(...mapped));

  test("is the answering file's key, else the caller's own real key", () => {
    expect(scope(web.fileKey, URL_KEY)).toEqual({ key: web.fileKey });
    for (const answered of [SESSION, RELAY, SECOND]) {
      expect(scope(answered, ` ${URL_KEY} `)).toEqual({ key: URL_KEY });
      expect(scope(answered, " AbC ", { matchedBy: "only-file" }, "AbC")).toEqual({ key: "AbC" });
      for (const unreal of [undefined, "Website", answered]) {
        expect(scope(answered, unreal, {}, answered)).toEqual({ key: undefined });
      }
    }
  });

  test("never takes the answering file's name for a key, however key-shaped", () => {
    const fileName = "MarketingDesignSystem";
    expect(scope(SESSION, "marketingdesignsystem ", { fileName })).toEqual({ isName: true });
    expect(scope(SESSION, "AbC", { fileName: "abc" }, "AbC")).toEqual({ isName: true });
    expect(scope(SESSION, URL_KEY, { matchedBy: "name" })).toEqual({ isName: true });
  });
});

test("isSessionKey matches only the keys the plugin generates", () => {
  for (const key of [SESSION, "unsaved-mfx2k8q1-a1b"]) expect(isSessionKey(key)).toBe(true);
  for (const key of ["unsaved-draft", "unsaved-my-draft", SESSION.toUpperCase(), RELAY, SECOND]) {
    expect(isSessionKey(key)).toBe(false);
  }
});
