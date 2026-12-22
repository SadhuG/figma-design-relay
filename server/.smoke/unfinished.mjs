/**
 * The state of a call the relay answered before its work ended (`running` or `queued`, with a
 * jobId), else undefined. A probe that got one has not passed: only get_job knows how it ends.
 */
export function unfinishedState(result) {
  const text = result?.content?.find((block) => block.type === "text")?.text;
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    return undefined;
  }
  const waiting = answer?.state === "running" || answer?.state === "queued";
  return waiting && typeof answer.jobId === "string" ? answer.state : undefined;
}
