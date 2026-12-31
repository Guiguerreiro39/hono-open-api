import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createProcessLifecycle, drainWorkerQueue } from "@/core/lifecycle";

function createTestProcessTarget() {
  const emitter = new EventEmitter();
  const exit = vi.fn();
  const off = vi.fn((event: string, listener: (...args: any[]) => void) => emitter.off(event, listener));
  return {
    emitter,
    exit,
    off,
    target: {
      on: (event: string, listener: (...args: any[]) => void) => emitter.on(event, listener),
      off,
      exit,
    },
  };
}

function expectDetachedOnce(proc: ReturnType<typeof createTestProcessTarget>) {
  expect(proc.off).toHaveBeenCalledTimes(4);
  for (const event of ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"] as const) {
    const callsForEvent = proc.off.mock.calls.filter(([name]) => name === event);
    expect(callsForEvent).toHaveLength(1);
    expect(proc.emitter.listenerCount(event)).toBe(0);
  }
}

function createTestLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
}

describe("process lifecycle helper (src/core/lifecycle.ts)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("handles SIGTERM single-flight and exits 0 after onShutdown resolves", async () => {
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    const events: string[] = [];

    const lifecycle = createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 5000,
      processTarget: proc.target,
      onShutdown: async (signal) => {
        events.push(`shutdown:${signal}`);
      },
    });

    expect(lifecycle.isShuttingDown()).toBe(false);
    proc.emitter.emit("SIGTERM", "SIGTERM");
    expect(lifecycle.isShuttingDown()).toBe(true);

    await vi.waitFor(() => {
      expect(proc.exit).toHaveBeenCalledWith(0);
    });

    expect(events).toEqual(["shutdown:SIGTERM"]);
    expect(proc.emitter.listenerCount("SIGTERM")).toBe(0);
    expect(proc.emitter.listenerCount("SIGINT")).toBe(0);
    expect(proc.emitter.listenerCount("uncaughtException")).toBe(0);
    expect(proc.emitter.listenerCount("unhandledRejection")).toBe(0);
  });

  it("forces immediate exit(1) on second SIGINT/SIGTERM without calling onShutdown twice", async () => {
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    let resolveDrain!: () => void;
    const onShutdown = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveDrain = resolve;
      }),
    );

    createProcessLifecycle({
      name: "worker",
      logger,
      shutdownTimeoutMs: 5000,
      processTarget: proc.target,
      onShutdown,
    });

    proc.emitter.emit("SIGINT", "SIGINT");
    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(proc.exit).not.toHaveBeenCalled();

    proc.emitter.emit("SIGTERM", "SIGTERM");
    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);

    resolveDrain();
  });

  it("escalates with onTimeout and exits 1 when shutdown exceeds shutdownTimeoutMs", async () => {
    vi.useFakeTimers();
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    const onTimeout = vi.fn();

    createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 250,
      processTarget: proc.target,
      onShutdown: () => new Promise(() => {}),
      onTimeout,
    });

    proc.emitter.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(249);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(proc.exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledWith("SIGTERM");
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it("logs fatal, awaits onFatalCleanup, and exits 1 on handleStartupError", async () => {
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    const order: string[] = [];

    const lifecycle = createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 5000,
      processTarget: proc.target,
      onShutdown: async () => {},
      onFatalCleanup: async () => {
        order.push("cleanup");
      },
    });

    await lifecycle.handleStartupError(new Error("EADDRINUSE"));

    expect(logger.fatal).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["cleanup"]);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it("logs fatal and exits 1 immediately on uncaughtException and unhandledRejection without graceful drain", async () => {
    const proc1 = createTestProcessTarget();
    const logger1 = createTestLogger();
    const onShutdown1 = vi.fn(async () => {});

    const lifecycle1 = createProcessLifecycle({
      name: "api",
      logger: logger1,
      shutdownTimeoutMs: 5000,
      processTarget: proc1.target,
      onShutdown: onShutdown1,
    });

    proc1.emitter.emit("uncaughtException", new Error("boom"));
    expect(lifecycle1.isShuttingDown()).toBe(true);
    expect(logger1.fatal).toHaveBeenCalledTimes(1);
    expect(onShutdown1).not.toHaveBeenCalled();
    expect(proc1.exit).toHaveBeenCalledWith(1);

    const proc2 = createTestProcessTarget();
    const logger2 = createTestLogger();
    const onShutdown2 = vi.fn(async () => {});

    const lifecycle2 = createProcessLifecycle({
      name: "worker",
      logger: logger2,
      shutdownTimeoutMs: 5000,
      processTarget: proc2.target,
      onShutdown: onShutdown2,
    });

    proc2.emitter.emit("unhandledRejection", new Error("rejected"));
    expect(lifecycle2.isShuttingDown()).toBe(true);
    expect(logger2.fatal).toHaveBeenCalledTimes(1);
    expect(onShutdown2).not.toHaveBeenCalled();
    expect(proc2.exit).toHaveBeenCalledWith(1);
  });

  it("forces worker close when drainWorkerQueue exceeds timeoutMs", async () => {
    vi.useFakeTimers();
    const logger = createTestLogger();
    const forceClose = vi.fn();
    const closeWorker = vi.fn(() => new Promise<void>(() => {}));

    const drainPromise = drainWorkerQueue(
      { closeWorker, forceClose, close: async () => {} },
      100,
      logger,
    );

    await vi.advanceTimersByTimeAsync(99);
    expect(forceClose).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await drainPromise;
    expect(forceClose).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("exits once and detaches each listener once when SIGTERM, SIGINT, unhandledRejection, and timeout race with late onShutdown resolution", async () => {
    vi.useFakeTimers();
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    let resolveDrain!: () => void;
    const onTimeout = vi.fn();

    createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 100,
      processTarget: proc.target,
      onShutdown: () => new Promise<void>((resolve) => {
        resolveDrain = resolve;
      }),
      onTimeout,
    });

    proc.emitter.emit("SIGTERM", "SIGTERM");
    proc.emitter.emit("SIGINT", "SIGINT");
    proc.emitter.emit("unhandledRejection", new Error("late rejection"));
    await vi.advanceTimersByTimeAsync(200);
    resolveDrain();
    await Promise.resolve();
    await Promise.resolve();

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(onTimeout).not.toHaveBeenCalled();
    expect(logger.fatal).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expectDetachedOnce(proc);
  });

  it("does not exit twice or log post-exit errors when onShutdown rejects after forced second-signal exit", async () => {
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    let rejectDrain!: (err: unknown) => void;

    const lifecycle = createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 5000,
      processTarget: proc.target,
      onShutdown: () => new Promise<void>((_resolve, reject) => {
        rejectDrain = reject;
      }),
    });

    const drain = lifecycle.shutdown("SIGTERM");
    const second = lifecycle.shutdown("SIGINT");
    rejectDrain(new Error("drain failed after forced exit"));
    await Promise.all([drain, second]);

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(logger.error).not.toHaveBeenCalled();
    expectDetachedOnce(proc);
  });

  it("does not exit twice or log escalation failure when onTimeout rejects after unhandledRejection exits", async () => {
    vi.useFakeTimers();
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    let rejectTimeout!: (err: unknown) => void;

    createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 100,
      processTarget: proc.target,
      onShutdown: () => new Promise(() => {}),
      onTimeout: () => new Promise<void>((_resolve, reject) => {
        rejectTimeout = reject;
      }),
    });

    proc.emitter.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(100);

    // Timeout has fired and onTimeout is pending; unhandledRejection wins the exit race.
    proc.emitter.emit("unhandledRejection", new Error("fatal during escalation"));
    rejectTimeout(new Error("timeout cleanup failed after exit"));
    await vi.advanceTimersByTimeAsync(0);

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(logger.fatal).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expectDetachedOnce(proc);
  });

  it("does not exit twice or log cleanup failure when onFatalCleanup rejects after unhandledRejection exits", async () => {
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    let rejectCleanup!: (err: unknown) => void;

    const lifecycle = createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 5000,
      processTarget: proc.target,
      onShutdown: async () => {},
      onFatalCleanup: () => new Promise<void>((_resolve, reject) => {
        rejectCleanup = reject;
      }),
    });

    const startupPromise = lifecycle.handleStartupError(new Error("startup boom"));
    proc.emitter.emit("unhandledRejection", new Error("rejection during startup cleanup"));
    rejectCleanup(new Error("cleanup failed after exit"));
    await startupPromise;

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(logger.fatal).toHaveBeenCalledTimes(2);
    expect(logger.error).not.toHaveBeenCalled();
    expectDetachedOnce(proc);
  });

  it("ignores post-exit shutdown, handleStartupError, and duplicate dispose calls", async () => {
    const proc = createTestProcessTarget();
    const logger = createTestLogger();
    const onShutdown = vi.fn(async () => {});
    const onFatalCleanup = vi.fn(async () => {});

    const lifecycle = createProcessLifecycle({
      name: "api",
      logger,
      shutdownTimeoutMs: 5000,
      processTarget: proc.target,
      onShutdown,
      onFatalCleanup,
    });

    proc.emitter.emit("uncaughtException", new Error("boom"));
    await lifecycle.shutdown("SIGTERM");
    await lifecycle.handleStartupError(new Error("late startup error"));
    lifecycle.dispose();

    expect(proc.exit).toHaveBeenCalledTimes(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
    expect(onShutdown).not.toHaveBeenCalled();
    expect(onFatalCleanup).not.toHaveBeenCalled();
    expect(logger.fatal).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expectDetachedOnce(proc);
  });
});
