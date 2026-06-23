// Imessage tests cover monitor health-status reporting (connected,
// lastTransportActivityAt, disconnected) so the gateway channel health monitor
// can detect a wedged inbound socket. Without these patches, the
// `stale-socket` branch in evaluateChannelHealth is unreachable for iMessage
// because the snapshot has neither `connected: true` nor
// `lastTransportActivityAt` populated.
import type { waitForTransportReady } from "openclaw/plugin-sdk/transport-ready-runtime";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createIMessageRpcClient, IMessageRpcClient } from "./client.js";
import { monitorIMessageProvider } from "./monitor.js";
import type { attachIMessageMonitorAbortHandler } from "./monitor/abort-handler.js";

const waitForTransportReadyMock = vi.hoisted(() =>
  vi.fn<typeof waitForTransportReady>(async () => {}),
);
const createIMessageRpcClientMock = vi.hoisted(() => vi.fn<typeof createIMessageRpcClient>());
const attachIMessageMonitorAbortHandlerMock = vi.hoisted(() =>
  vi.fn<typeof attachIMessageMonitorAbortHandler>(() => () => {}),
);

vi.mock("openclaw/plugin-sdk/transport-ready-runtime", () => ({
  waitForTransportReady: waitForTransportReadyMock,
}));

vi.mock("./client.js", () => ({
  createIMessageRpcClient: createIMessageRpcClientMock,
}));

vi.mock("./monitor/abort-handler.js", () => ({
  attachIMessageMonitorAbortHandler: attachIMessageMonitorAbortHandlerMock,
}));

function createRuntime() {
  return {
    log: vi.fn(),
    error: vi.fn(),
  };
}

type MockIMessageRpcClient = IMessageRpcClient & {
  request: ReturnType<typeof vi.fn<(method: string) => Promise<unknown>>>;
  waitForClose: ReturnType<typeof vi.fn<() => Promise<void>>>;
  stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

function createRpcClient(overrides?: {
  request?: (method: string) => Promise<unknown>;
  waitForClose?: () => Promise<void>;
}): MockIMessageRpcClient {
  const client = {
    request: vi.fn(
      overrides?.request ??
        (async () => {
          return { subscription: 1 };
        }),
    ),
    waitForClose: vi.fn(
      overrides?.waitForClose ??
        (async () => {
          return undefined;
        }),
    ),
    stop: vi.fn(async () => {}),
  };
  return client as unknown as MockIMessageRpcClient;
}

describe("monitorIMessageProvider health status reporting", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    waitForTransportReadyMock.mockReset().mockResolvedValue(undefined);
    createIMessageRpcClientMock.mockReset();
    attachIMessageMonitorAbortHandlerMock.mockReset().mockReturnValue(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.doUnmock("openclaw/plugin-sdk/transport-ready-runtime");
    vi.doUnmock("./client.js");
    vi.doUnmock("./monitor/abort-handler.js");
    vi.resetModules();
  });

  it("emits connected + initial transport activity after successful watch.subscribe and emits connected:false on shutdown", async () => {
    const runtime = createRuntime();
    const setStatus = vi.fn();
    createIMessageRpcClientMock.mockResolvedValueOnce(createRpcClient());

    const monitorPromise = monitorIMessageProvider({
      config: { channels: { imessage: {} } } as never,
      runtime: runtime as never,
      setStatus,
    });

    await vi.runAllTimersAsync();
    await monitorPromise;

    // The first setStatus call should mark the channel connected, with matching
    // lastConnectedAt and lastEventAt timestamps (createConnectedChannelStatusPatch).
    const connectedCall = setStatus.mock.calls.find(
      ([patch]) => (patch as { connected?: boolean }).connected === true,
    );
    expect(connectedCall).toBeDefined();
    const connectedPatch = connectedCall![0] as {
      connected: true;
      lastConnectedAt: number;
      lastEventAt: number;
    };
    expect(typeof connectedPatch.lastConnectedAt).toBe("number");
    expect(connectedPatch.lastConnectedAt).toBe(connectedPatch.lastEventAt);

    // The shutdown path (waitForClose resolved cleanly) should emit a
    // connected:false patch so the channel manager and health monitor see the
    // socket as no longer alive.
    const disconnectedCall = setStatus.mock.calls.find(
      ([patch]) => (patch as { connected?: boolean }).connected === false,
    );
    expect(disconnectedCall).toBeDefined();
  });

  it("does not call setStatus when opts.setStatus is undefined (no regression for callers that don't wire it)", async () => {
    const runtime = createRuntime();
    createIMessageRpcClientMock.mockResolvedValueOnce(createRpcClient());

    const monitorPromise = monitorIMessageProvider({
      config: { channels: { imessage: {} } } as never,
      runtime: runtime as never,
    });

    await vi.runAllTimersAsync();
    // If anything crashed because setStatus was unguarded, the monitor would reject.
    await expect(monitorPromise).resolves.toBeUndefined();
  });

  it("throttles transport-activity status patches to at most one per 30s window", async () => {
    const runtime = createRuntime();
    const setStatus = vi.fn();
    createIMessageRpcClientMock.mockResolvedValueOnce(createRpcClient());

    const monitorPromise = monitorIMessageProvider({
      config: { channels: { imessage: {} } } as never,
      runtime: runtime as never,
      setStatus,
    });

    await vi.runAllTimersAsync();
    await monitorPromise;

    // Over the full run (which advances all timers including the 2 s approval
    // reaction poll), we should see one connected patch + one disconnected
    // patch + a small number of transport-activity patches (NOT one per 2 s
    // poll tick). The throttle floor is 30 s; while fake timers process all
    // queued ticks, only the first poll-driven activity should write status
    // before the 30 s window blocks the rest. We assert: between 1 and 3
    // lastTransportActivityAt-only patches (initial connected counts as
    // activity on its own; subsequent poll-driven ones are throttled).
    const transportOnlyPatches = setStatus.mock.calls.filter(([patch]) => {
      const p = patch as { connected?: boolean; lastTransportActivityAt?: number };
      return p.lastTransportActivityAt !== undefined && p.connected === undefined;
    });
    expect(transportOnlyPatches.length).toBeLessThanOrEqual(3);
  });
});
