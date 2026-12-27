import { afterEach, expect, jest, test } from "bun:test";
import { Election } from "./election.js";
import { Role } from "./types.js";

afterEach(() => void jest.useRealTimers());

/** A process that leads when the port is `free`, and sees a leader while one is `alive`. */
function process(port: { free: boolean; alive: boolean }) {
  const node = {
    role: Role.Unknown,
    attempts: 0,
    async becomeLeader() {
      node.attempts++;
      if (!port.free) throw new Error("EADDRINUSE");
      node.role = Role.Leader;
    },
    becomeFollower: () => void (node.role = Role.Follower),
    pingLeader: async () => port.alive,
  };
  return { node, election: new Election(node as any) };
}
/** Five seconds: at least one check, whatever the jitter. */
const wait = async () => {
  jest.advanceTimersByTime(5_000);
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("a follower takes over when its leader stops answering, and not before", async () => {
  jest.useFakeTimers();
  const port = { free: false, alive: true };
  const { node, election } = process(port);
  await election.start();
  await wait();
  expect([node.role, node.attempts]).toEqual([Role.Follower, 1]);
  port.alive = false;
  await wait();
  // Another process may hold the port first; the next check tries again.
  expect(node.role).toBe(Role.Follower);
  port.free = true;
  await wait();
  expect(node.role).toBe(Role.Leader);
  const { attempts } = node;
  await wait();
  election.stop();
  expect(node.attempts).toBe(attempts);
});

test("a port held by something else leaves the role open until it is free or led", async () => {
  jest.useFakeTimers();
  const port = { free: false, alive: false };
  const { node, election } = process(port);
  await election.start();
  expect(node.role).toBe(Role.Unknown);
  port.alive = true;
  await wait();
  expect(node.role).toBe(Role.Follower);
  election.stop();
  port.alive = false;
  port.free = true;
  await wait();
  expect(node.role).toBe(Role.Follower);
});
