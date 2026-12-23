/** What the relay tells an agent about calls and jobs whose outcome is late, lost or cut short. */
import {
  ABSOLUTE_CEILING_MS,
  HARD_CEILING_MS,
  JOB_TRACKED_TOOLS,
  RESULT_DROPPED_MESSAGE,
  STALL_MS,
} from "./jobs.js";
import type { JobRecord } from "./jobs.js";
import { isReadRequest } from "./reads.js";
import { RUN_SCRIPT_FONTS } from "./types.js";
import type { BridgeResponse } from "./types.js";

/** Tools the leader's bridge answers itself, without a plugin round trip. */
export const LOCAL_TOOLS: ReadonlySet<string> = new Set(["list_files", "get_job", "cancel_job"]);

/** The plugin's code for a call it refused before its work began, and for a stopped script. */
export const NOT_STARTED_CODE = "not-started";
export const CANCELLED_CODE = "cancelled";

/**
 * A lost quick edit: it is ended first (a read can run before it finishes), and a copy of the
 * file can take the key meanwhile, where the edit would only look missing.
 */
const CHECK_QUICK_EDIT =
  "make sure it has ended (closing or relaunching the plugin in the window it went to ends it), and that the file open now is that document, not a copy of it (ask the user if unsure). Then look for the edit there, and retry only if it is missing.";

export const EDIT_MAY_FINISH = `The edit may already be under way in Figma and may still finish. Before retrying, ${CHECK_QUICK_EDIT}`;

/** Said of every script whose end the relay has not heard of. */
export const MAY_STILL_RUN =
  "Figma may still be running it: make sure it has ended (closing or relaunching the plugin in its window ends it, and any other job there) and that the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file before re-running.";

/** What replaces it once the plugin has answered after all. */
const HAS_ENDED =
  "The script has since ended: make sure the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file before re-running.";

export const LOST_REASON = `unknown to this relay — it may have restarted, or another relay session took over. The script may have finished. ${MAY_STILL_RUN}`;

export const RELAUNCHED_REASON =
  "Another run of the plugin took this file's key: the plugin restarted (then this job is no longer running), or the file was opened in another window (then its script may still be running there, and the job may still finish if that window reconnects within 5 minutes). Call get_job. Before re-running, make sure the old run has ended (close the other window or relaunch the plugin in it) and that the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file.";

const CANCELLED = "Cancelled by request. Changes made before the cancel remain.";
const UNDO_CAVEAT =
  "only if it made any edits (a script stopped before its first one leaves nothing to undo, and an undo would take back earlier work), nothing else (another window of the file included) edited the file while it ran or since";

export const CANCELLED_MESSAGE = `${CANCELLED} One undo removes them ${UNDO_CAVEAT} and the script never called figma.commitUndo(); otherwise inspect the file before undoing.`;

/** The plugin had released it from its queue: its edits can't be told from the next job's. */
export const CANCELLED_RELEASED_MESSAGE = `${CANCELLED} This job was released from the queue while it ran, so its changes can't be told apart from the next job's and no single undo is known to remove them: inspect the file before undoing or re-running.`;

/** It ran beside an earlier job the queue had released. */
export const CANCELLED_OVERLAPPED_MESSAGE = `${CANCELLED} An earlier job the queue had released was still running beside this one, so no single undo is known to remove only this job's changes: inspect the file before undoing or re-running.`;

const CANCEL_IF_RECEIVED =
  "If the plugin receives it, a job still waiting in the queue is removed before it starts, and a running script stops only if it pauses (about 20 ms) between batches and then calls figma; without such pauses it runs to the end, as does a running search, import or diagram. Call get_job: it shows cancelRequested: true once the plugin confirms.";

export const CANCEL_BUSY_MESSAGE = `The cancel was sent, but Figma has not confirmed the cancel within 10 seconds (it is probably busy with the job), so whether it will stop is not known. ${CANCEL_IF_RECEIVED}`;

export const CANCEL_UNWRITTEN_MESSAGE = `The connection to Figma has not finished sending the cancel after 10 seconds. It may still go out, so whether the job will stop is not known. ${CANCEL_IF_RECEIVED}`;

export const CANCEL_SENT_MESSAGE = `Cancel sent. The script stops at its next call into figma; property writes on layers it already holds continue until then. Changes made before then remain. One undo removes them ${UNDO_CAVEAT}, the script never called figma.commitUndo() and get_job does not report its changes as unreliable; otherwise inspect the file before undoing. The job reads running until it stops: call get_job for the final state.`;

export const CANCEL_REQUESTED_LINE =
  "The plugin has confirmed a cancel: it takes effect at the script's next call into figma.";

export const CANCEL_TOO_LATE_NOTE =
  "A cancel was requested, but the script ended on its own: it may have finished first, or stopped early on relay.cancelled(), so check whether its work is complete.";

export const REMOVED_FROM_QUEUE_MESSAGE =
  "Removed from the queue before it started. Nothing was changed.";

/** The plugin refuses to start a job 10 s before its cap; no such answer came. */
const QUEUED_CAP_REASON = `Waited in the queue for 60 minutes with no start reported. The plugin should have refused to start it by now, but that is not confirmed (an older plugin, or a lost message), so it may have run. ${MAY_STILL_RUN}`;

const STARTED_UNSEEN_CAP_REASON = `reached the 60-minute limit, counted from when the call was sent, while the plugin was disconnected; it had started by then (when is unknown). ${MAY_STILL_RUN}`;

const LATE_ANSWER_CAP_REASON =
  "Its answer arrived after the 60-minute limit, counted from when the call was sent (the plugin was disconnected meanwhile), so the job ended failed, not done. The script may have run to the end: make sure the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file before re-running.";

/** The error for a request the relay stopped waiting on; the plugin may still finish it. */
export function timeoutMessage(requestType: string, requestId: string): string {
  const waited =
    "Request timed out (3 minutes). It may have waited in the plugin's queue behind a running job (get_job lists them), or Figma may still be running it, and its edits may continue to appear. Do not re-run the same call blindly: ";
  if (!isReadRequest(requestType) && !JOB_TRACKED_TOOLS.has(requestType)) {
    return `${waited}${CHECK_QUICK_EDIT}`;
  }
  const isScript = requestType === "run_script" || requestType === RUN_SCRIPT_FONTS;
  return `${waited}inspect the result first (the ids you planned to create, or the page) before retrying.${isScript ? ` Request id: ${requestId}.` : ""}`;
}

/** How a relay before 0.14 words a dropped connection, and what a current one adds to it. */
const BARE_DROP = /^(Plugin disconnected: |Plugin connection error \(|Bridge closed(\n|$))/;
const CURRENT_DROP = /\(job [\w-]+; call get_job|\. The edit may already be under way in Figma/;

/** An older leader's bare disconnect error, with what may still be running added. */
export function withDropAdvice(error: string, code: string | undefined, type: string): string {
  if (code !== undefined || isReadRequest(type) || LOCAL_TOOLS.has(type)) return error;
  if (!BARE_DROP.test(error) || CURRENT_DROP.test(error)) return error;
  return `${error}${/[.!?]$/.test(error) ? "" : "."} ${JOB_TRACKED_TOOLS.has(type) ? MAY_STILL_RUN : EDIT_MAY_FINISH}`;
}

/** What a caller does when its call went out and the relay closed before the answer came. */
export function afterRelayClosed(type: string): string {
  if (type === "cancel_job") {
    return "Whether the cancel arrived is not known: check in Figma whether the script stopped.";
  }
  if (isReadRequest(type) || LOCAL_TOOLS.has(type)) {
    return "It changes nothing in the file: send it again.";
  }
  if (!JOB_TRACKED_TOOLS.has(type)) return EDIT_MAY_FINISH;
  return `A new relay session would not know this call, so sending it again, even with the same requestKey, could run it twice. ${MAY_STILL_RUN}`;
}

/** For a caller whose relay is from before jobs. */
export const noJobToolsMessage = (jobId: string): string =>
  `Figma has not finished this call after 170 seconds; it goes on as job ${jobId}, which get_job follows. Do not re-run it: that could repeat its edits.`;

export const withoutJobTools = (error: string): string =>
  /\b(?:get|cancel)_job\b/.test(error)
    ? `${error}\n\nThis AI tool's relay session is older than the one it goes through, so it has no get_job: restart this AI tool so both run the same relay version, then call it. Or make sure the work in Figma has ended and the file open now is the one it ran in, not a copy, then inspect the file.`
    : error;

/** A search edits nothing, so whether it still runs never matters to a retry. */
export const editsNothing = (job: JobRecord): boolean => job.tool === "search_design_system";

/** A job's reason as it stands now: a late answer proves the script is over. */
export function reasonNow(job: JobRecord): string | undefined {
  if (job.endedAt === undefined || job.response || job.reason === undefined) return job.reason;
  if (job.reason.includes(MAY_STILL_RUN)) return ended(job.reason);
  return job.lostTrack
    ? "The relay lost track of this job while it ran, and its answer came too late to be kept."
    : job.reason;
}

const ended = (reason: string): string => reason.replace(MAY_STILL_RUN, HAS_ENDED);

/** What to do before a different call under a key some job used: that job may still be editing. */
export function beforeOtherCall(job: JobRecord): string {
  if (editsNothing(job) || job.endedAt !== undefined) return "";
  if (["running", "stalled", "queued"].includes(job.state)) {
    return ` That job is still ${job.state === "queued" ? "queued" : "running"}: wait for it with get_job, then inspect the file.`;
  }
  return ` ${MAY_STILL_RUN}`;
}

/** Where a queued job stands. */
export function queuedLine(job: JobRecord): string {
  const { waitingBehind: behind, queuePosition = "?" } = job.progress ?? {};
  const where = behind ? `job ${behind.jobId} (${behind.tool})` : "other editing calls";
  return `behind ${where}, position ${queuePosition}`;
}

/** The answer of a call whose job is still in Figma. */
export function stillInFigma(job: JobRecord, now: number): Record<string, unknown> {
  const queued = job.state === "queued";
  const where = queued
    ? `Waiting in Figma as job ${job.jobId}, ${queuedLine(job)}.`
    : `Still running in Figma as job ${job.jobId}.`;
  return {
    state: queued ? "queued" : "running",
    ...(queued ? { queuePosition: job.progress?.queuePosition } : {}),
    jobId: job.jobId,
    elapsedMs: now - (job.startedAt ?? job.createdAt),
    message: `${where} Call get_job with this jobId before changing these layers or re-running.`,
    ...(job.cancelRequested ? { cancelRequested: true } : {}),
  };
}

/** What a retry of a failed or cancelled job should do next: its edits may still be there. */
function afterFailure(job: JobRecord): string {
  if (editsNothing(job) || (job.response?.code ?? job.code) === NOT_STARTED_CODE) {
    return "Use a new requestKey to run it again.";
  }
  if (job.endedAt === undefined) {
    return `${MAY_STILL_RUN} Remove or finish what it made, then use a new requestKey.`;
  }
  const ids = job.resultDropped ? " Its list of changed layers is no longer kept." : "";
  return `Any edits it made before it ended remain.${ids} Before running it again, inspect the file (get_node, get_screenshot) and remove or finish that work, then use a new requestKey.`;
}

export function lostNext(job: JobRecord): string {
  if (editsNothing(job)) {
    return `Its outcome is unknown; a search changes nothing, so it can be run again. Job ${job.jobId}.`;
  }
  if (job.endedAt !== undefined) return HAS_ENDED;
  return `Its outcome is unknown. The relay takes it back only if the plugin reconnects within 5 minutes: call get_job with jobId ${job.jobId} until then. After that, ${MAY_STILL_RUN}`;
}

export function expiredNext(job: JobRecord): string {
  if (editsNothing(job)) return "A search changes nothing, so it can be run again.";
  if (job.endedAt !== undefined) {
    return "It had ended: make sure the file open now is the one it ran in, not a copy of it (ask the user if unsure), then inspect the file for its outcome before re-running.";
  }
  return `The relay never heard how it ended. ${MAY_STILL_RUN}`;
}

/** The answer a repeated requestKey gets: the first job's current answer, marked duplicate. */
export function duplicateAnswer(job: JobRecord, now: number): BridgeResponse {
  const { jobId, state, requestKey, response } = job;
  const reply = { type: job.tool, requestId: jobId };
  const matched = `requestKey "${requestKey}" matched job ${jobId}`;
  if (state === "done") {
    const kept = response?.data;
    const data = job.resultDropped
      ? {
          state,
          jobId,
          resultDropped: true,
          message: `${RESULT_DROPPED_MESSAGE} Nothing was sent to Figma: ${matched}.`,
        }
      : kept && typeof kept === "object" && !Array.isArray(kept)
        ? kept
        : { data: kept };
    return { ...reply, data: { ...data, duplicate: true } };
  }
  if (state === "expired") {
    return {
      ...reply,
      error: `This was a duplicate call: ${matched}, whose record has expired. Nothing was sent to Figma. ${expiredNext(job)} Only if its work is missing, use a new requestKey.`,
    };
  }
  if (state === "failed" || state === "cancelled" || state === "lost") {
    const why = response?.error ?? reasonNow(job) ?? `the job ${state}`;
    const code = response?.code ?? job.code;
    const next =
      state === "lost"
        ? `${lostNext(job)} Only if its work is missing, use a new requestKey.`
        : afterFailure(job);
    return {
      ...reply,
      ...(code === undefined ? {} : { code }),
      error: `${why}\n\nThis was a duplicate call: ${matched}, which ${state === "lost" ? "was lost" : state}. Nothing was sent to Figma. ${next}`,
    };
  }
  return { ...reply, data: { ...stillInFigma(job, now), duplicate: true } };
}

const minutes = (ms: number): number => Math.round(ms / 60_000);

/** Why the 15-minute ceiling ended a job, its stall window included. */
export function ceilingReason(from: number, lastProgressAt: number | undefined, now: number) {
  if (lastProgressAt === undefined) return `exceeded 15 minutes. ${MAY_STILL_RUN}`;
  const ran = `ran for ${minutes(now - from)} minutes and`;
  const stallEnd = lastProgressAt + STALL_MS;
  if (stallEnd <= from + HARD_CEILING_MS) {
    return `${ran} hit the 15-minute limit; no progress for ${minutes(now - lastProgressAt)} minutes. ${MAY_STILL_RUN}`;
  }
  if (stallEnd >= from + ABSOLUTE_CEILING_MS) {
    return `${ran} reached the 60-minute limit, which progress cannot extend. ${MAY_STILL_RUN}`;
  }
  return `${ran} stopped reporting progress (none for 2 minutes after the 15-minute limit). ${MAY_STILL_RUN}`;
}

const absoluteCapReason = ({ createdAt: sentAt, ranFrom = sentAt }: JobRecord, now: number) =>
  ranFrom > sentAt
    ? `ran for ${minutes(now - ranFrom)} minutes after waiting ${minutes(ranFrom - sentAt)} in the queue, and reached the 60-minute limit, counted from when the call was sent, which neither the queue nor progress can extend. ${MAY_STILL_RUN}`
    : `ran for ${minutes(now - sentAt)} minutes and reached the 60-minute limit, counted from when the call was sent, which progress cannot extend. ${MAY_STILL_RUN}`;

/**
 * Why the 60-minute cap ended a job: still queued (by this report, or the last word when it says
 * nothing), started at an unknown time, or ran from a known start.
 */
export function capReason(
  job: JobRecord,
  now: number,
  report: { queuePosition?: number; worked?: boolean } = {}
): string {
  const lastQueued = (job.progress?.queuePosition ?? 0) > 0;
  const queued =
    report.queuePosition === undefined ? !report.worked && lastQueued : report.queuePosition > 0;
  if (queued) return QUEUED_CAP_REASON;
  if (lastQueued && job.ranFrom === undefined) return STARTED_UNSEEN_CAP_REASON;
  return absoluteCapReason(job, now);
}

/** Why a job whose answer came after its cap ended failed; its script is over. */
export const lateAnswerReason = (job: JobRecord, wasLost: boolean, now: number): string =>
  wasLost ? LATE_ANSWER_CAP_REASON : ended(absoluteCapReason(job, now));

/**
 * What the plugin's answer means for a job a cancel was asked for: only its codes count, never
 * the words, since a script can throw either message after changing the file.
 */
export function cancelOutcome(
  resp: BridgeResponse,
  cancelling: boolean
): { resp: BridgeResponse; cancelled?: string; note?: string } {
  const { error, code } = resp;
  if (code === NOT_STARTED_CODE && error && /^Cancelled before it started/.test(error)) {
    return { resp, cancelled: error };
  }
  if (code !== CANCELLED_CODE || !error || !/Cancelled by request/.test(error)) {
    return cancelling ? { resp, note: CANCEL_TOO_LATE_NOTE } : { resp };
  }
  const { unreliable, overlapped, note } = (resp.changes ?? {}) as Record<string, unknown>;
  // The relay's words, then the plugin's line of what the script changed before it stopped; a
  // released job's changes can't be listed, so its note stands instead.
  let cancelled = CANCELLED_MESSAGE;
  let changed = /\nChanges: [^\n]*/.exec(error)?.[0] ?? "";
  if (unreliable === true && overlapped === true) {
    cancelled = CANCELLED_OVERLAPPED_MESSAGE;
  } else if (unreliable === true) {
    cancelled = CANCELLED_RELEASED_MESSAGE;
    changed = typeof note === "string" && note ? `\n${note.slice(0, 500)}` : "";
  }
  return { resp: { ...resp, error: `${cancelled}${changed}` }, cancelled };
}
