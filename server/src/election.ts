import type { Node } from "./node.js";
import { Role } from "./types.js";

/**
 * Leader election: the process that binds the port leads; the rest follow it, check it every few
 * seconds, and take over when it stops answering.
 */
export class Election {
  private interval: ReturnType<typeof setInterval> | undefined;

  constructor(private node: Node) {}

  async start(): Promise<void> {
    await this.determineRole();
    // Jittered (3-5 s), so followers don't all try to take over at once.
    const every = 3_000 + Math.random() * 2_000;
    this.interval = setInterval(() => void this.check(), every);
  }

  stop(): void {
    clearInterval(this.interval);
  }

  private async check(): Promise<void> {
    if (this.node.role === Role.Unknown) return this.determineRole();
    if (this.node.role === Role.Leader || (await this.node.pingLeader())) return;
    console.error("Leader not responding, attempting takeover...");
    try {
      await this.node.becomeLeader();
    } catch (err) {
      console.error("Failed to become leader:", err);
    }
  }

  private async determineRole(): Promise<void> {
    try {
      await this.node.becomeLeader();
    } catch {
      // The port is likely in use. With no healthy leader on it, the next check tries again.
      if (await this.node.pingLeader()) this.node.becomeFollower();
    }
  }
}
