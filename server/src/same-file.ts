import { errorText, fileOfError, pinMismatch } from "./types.js";
import type { BridgeResponse, SendOptions } from "./types.js";

// A tool that makes several requests must keep them on the file that answered the first one: by
// key alone, a later request could reach a copy of the file that took the key since.

export interface FileSender {
  sendWithParams(
    requestType: string,
    nodeIds?: string[],
    params?: Record<string, unknown>
  ): Promise<BridgeResponse>;
}

type Send = (
  requestType: string,
  nodeIds?: string[],
  params?: Record<string, unknown>,
  fileKey?: string,
  options?: SendOptions
) => Promise<BridgeResponse>;

type Answered = Pick<BridgeResponse, "fileKey" | "session">;

/** Why nothing more can be sent after this first answer or error; undefined when it can. */
export function followUpBlocker({ fileKey, session }: Answered): string | undefined {
  if (!fileKey) {
    return "the relay did not say which file answered the first request, so this one was not sent rather than risk reaching a different file. It is probably an older relay (before 0.12.0): restart it, then call the tool again.";
  }
  if (session === undefined) {
    return `the relay did not say which plugin session of ${fileKey} answered the first request, so this one was not sent: it could reach a copy of the file that took the key since. It is probably an older relay (0.12) or an older plugin: restart the relay and relaunch the plugin, then call the tool again.`;
  }
  return undefined;
}

/**
 * Why a plugin's answer can't be written into a workspace file; undefined when it can. An older
 * leader ignores `exact`, so a supplied fileKey must be confirmed by the answer itself.
 */
export function unconfirmedAnswer(
  fileKey: string | undefined,
  { matchedBy, ...answer }: Pick<BridgeResponse, "fileKey" | "session" | "matchedBy">
): string | undefined {
  if (!answer.fileKey) {
    return "The relay did not say which file answered, so the mapping could pair another file's component with this key. It is probably an older relay (before 0.12.0): restart it, then call the tool again.";
  }
  if (answer.session === undefined) {
    return `The relay did not say which plugin session of ${answer.fileKey} answered, so the mapping could come from a copy that took its key. It is probably an older relay (0.12) or plugin: restart the relay and relaunch the plugin, then call the tool again.`;
  }
  if (fileKey === undefined) return undefined;
  const asked = `fileKey ${JSON.stringify(fileKey)}`;
  if (matchedBy === "name") {
    return `${asked} matched a file by its name, not exactly, so it is not a Figma file key and the answer may not be the file you meant. Pass the exact fileKey from list_files, and figmaFileKey (the part after /design/ in the file's URL) when it shows a relay-… key.`;
  }
  if (matchedBy === "key" && answer.fileKey === fileKey.trim()) return undefined;
  return `${asked} was not confirmed as the file that answered: the relay reported ${JSON.stringify(answer.fileKey)}${matchedBy ? `, found by ${matchedBy}` : ", without saying how it found it"}. It is probably an older relay that ignores exact routing: restart it, check list_files, then call the tool again.`;
}

/**
 * Sends a tool's requests to one file. Only the first may use the forgiving lookup, and not when
 * `firstExact`; the file and plugin session it reached, in its answer or its error, then hold for
 * the rest. When it names neither, the rest are refused unsent. With `session`, every request is
 * held to `fileKey` and that session from the start. Keeps the first notice.
 */
export function sameFileSender(
  send: Send,
  fileKey?: string,
  firstExact = false,
  session?: string
): FileSender & { readonly notice: string | undefined } {
  let pin = session !== undefined && fileKey !== undefined ? { fileKey, session } : undefined;
  let blocked: string | undefined;
  let notice: string | undefined;
  const pinTo = (first: Answered): void => {
    blocked = followUpBlocker(first);
    if (!blocked) pin = { fileKey: first.fileKey!, session: first.session! };
  };
  return {
    async sendWithParams(requestType, nodeIds, params) {
      if (blocked) throw new Error(`Not sent: ${blocked}`);
      let resp: BridgeResponse;
      if (pin) {
        const options = { exact: true, session: pin.session };
        resp = await send(requestType, nodeIds, params, pin.fileKey, options);
        // Checked on the answer too: a leader that ignored the pin may have asked a copy.
        const mismatch = pinMismatch(resp, pin.fileKey, pin.session);
        if (mismatch) throw new Error(mismatch);
      } else {
        try {
          resp = await send(
            requestType,
            nodeIds,
            params,
            fileKey,
            firstExact ? { exact: true } : {}
          );
        } catch (err) {
          const file = fileOfError(err);
          if (file) pinTo(file);
          else {
            blocked = `the first request failed before reaching a file (${errorText(err)}), so this one was not sent rather than risk reaching a different file. Fix that, then call the tool again.`;
          }
          throw err;
        }
        pinTo(resp);
      }
      notice ??= resp.notice;
      return resp;
    },
    get notice() {
      return notice;
    },
  };
}
