import { describe, expect, test } from "bun:test";
import { EditQueue } from "./edit-queue";

const tick = () => new Promise((r) => setTimeout(r, 0));

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

describe("EditQueue", () => {
  test("two editing tasks that await between writes do not interleave", async () => {
    const queue = new EditQueue(() => {});
    const log: string[] = [];
    const task = (name: string) => async () => {
      log.push(`${name}1`);
      await tick();
      log.push(`${name}2`);
    };
    await Promise.all([
      queue.run("a", "create_frame", task("a")),
      queue.run("b", "run_script", task("b")),
    ]);
    expect(log).toEqual(["a1", "a2", "b1", "b2"]);
  });

  test("a read runs while an edit is in progress", async () => {
    const queue = new EditQueue(() => {});
    const g = gate();
    const edit = queue.run("a", "create_frame", () => g.promise);
    let read = false;
    await queue.run("r", "get_node", async () => {
      read = true;
    });
    expect(read).toBe(true);
    g.open();
    await edit;
  });

  test("positions are reported and decrease", async () => {
    const reports: Array<[string, number]> = [];
    const queue = new EditQueue((id, n) => reports.push([id, n]));
    const g = gate();
    const a = queue.run("a", "create_frame", () => g.promise);
    const b = queue.run("b", "create_frame", async () => {});
    const c = queue.run("c", "create_frame", async () => {});
    expect(reports).toEqual([
      ["b", 1],
      ["c", 2],
    ]);
    expect(queue.length).toBe(2);
    g.open();
    await Promise.all([a, b, c]);
    expect(reports).toEqual([
      ["b", 1],
      ["c", 2],
      ["b", 0],
      ["c", 1],
      ["c", 0],
    ]);
    expect(queue.length).toBe(0);
  });

  test("removed task never starts and rejects with Cancelled before it started", async () => {
    const queue = new EditQueue(() => {});
    const g = gate();
    const a = queue.run("a", "create_frame", () => g.promise);
    let started = false;
    const b = queue.run("b", "create_frame", async () => {
      started = true;
    });
    const rejected = b.then(
      () => "resolved",
      (e: Error) => e.message
    );
    expect(queue.remove("b")).toBe(true);
    expect(queue.remove("b")).toBe(false);
    expect(queue.remove("a")).toBe(false);
    g.open();
    await a;
    expect(await rejected).toBe("Cancelled before it started. Nothing was changed.");
    expect(started).toBe(false);
  });

  test("removing a middle waiting job re-reports the positions behind it", async () => {
    const reports: Array<[string, number]> = [];
    const queue = new EditQueue((id, n) => reports.push([id, n]));
    const g = gate();
    const a = queue.run("a", "create_frame", () => g.promise);
    const b = queue.run("b", "create_frame", async () => {});
    const c = queue.run("c", "create_frame", async () => {});
    const d = queue.run("d", "create_frame", async () => {});
    const bRejected = b.catch(() => {});
    reports.length = 0;
    expect(queue.remove("b")).toBe(true);
    expect(reports).toEqual([
      ["c", 1],
      ["d", 2],
    ]);
    g.open();
    await Promise.all([a, bRejected, c, d]);
  });

  test("a failing task does not block the next", async () => {
    const queue = new EditQueue(() => {});
    const a = queue.run("a", "create_frame", async () => {
      throw new Error("boom");
    });
    const b = queue.run("b", "create_frame", async () => "ok");
    await expect(a).rejects.toThrow("boom");
    expect(await b).toBe("ok");
  });

  test("a task that throws synchronously does not deadlock the queue", async () => {
    const queue = new EditQueue(() => {});
    const a = queue.run("a", "create_frame", (() => {
      throw new Error("sync");
    }) as () => Promise<void>);
    const b = queue.run("b", "create_frame", async () => "ok");
    await expect(a).rejects.toThrow("sync");
    expect(await b).toBe("ok");
  });

  test("an untracked editing call queues too (reports are the caller's to filter)", async () => {
    const reports: Array<[string, number]> = [];
    const queue = new EditQueue((id, n) => reports.push([id, n]));
    const g = gate();
    const a = queue.run("a", "run_script", () => g.promise);
    const b = queue.run("untracked", "create_frame", async () => "ok");
    expect(reports).toEqual([["untracked", 1]]);
    g.open();
    await a;
    expect(await b).toBe("ok");
  });
});
