export type ConnectionStatus = "Live" | "Reconnecting" | "Polling";

export const SSE_STALE_MS = 30000;
export const POLL_INTERVAL_MS = 3000;
export const POLL_ESCALATE_MS = 15000;
export const POLL_ESCALATE_FAILURES = 3;

export interface StreamEventPayload {
  type: string;
  session_id?: string;
  version?: number | null;
  server_time?: string;
}

export interface StreamAdapterCallbacks {
  onOpen: () => void;
  onEvent: (ev: StreamEventPayload) => void;
  onHeartbeat: (serverTime?: string) => void;
  onError: (statusCode?: number) => void;
}

export interface StreamAdapter {
  open: (callbacks: StreamAdapterCallbacks) => void;
  close: () => void;
}

export interface StreamMachineOptions {
  adapter: StreamAdapter;
  fetchSnapshot: () => Promise<void>;
  onStatusChange: (status: ConnectionStatus) => void;
  onUnauthorized: () => void;
  onServerTime?: (iso: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
  random?: () => number;
}

export function createBrowserEventSourceAdapter(url: string): StreamAdapter {
  let es: EventSource | null = null;
  return {
    open(callbacks) {
      if (es) es.close();
      es = new EventSource(url, { withCredentials: true });
      es.onopen = () => callbacks.onOpen();
      es.onmessage = (msg) => {
        try {
          const data = JSON.parse(msg.data) as StreamEventPayload;
          if (data.type === "heartbeat" || data.type === "connected") {
            callbacks.onHeartbeat(data.server_time);
          } else {
            callbacks.onEvent(data);
          }
        } catch {
          callbacks.onHeartbeat();
        }
      };
      es.onerror = () => {
        callbacks.onError();
      };
    },
    close() {
      if (es) {
        es.close();
        es = null;
      }
    },
  };
}

export function createQueueConnectionMachine(opts: StreamMachineOptions) {
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn, ms) => window.setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => window.clearTimeout(id));
  const rand = opts.random ?? (() => Math.random());

  let stopped = false;
  let status: ConnectionStatus = "Reconnecting";
  let lastActivityMs = now();
  let failCount = 0;
  let disconnectStartedMs: number | null = null;
  let reconnectTimer: number | null = null;
  let pollTimer: number | null = null;
  let staleTimer: number | null = null;

  const setStatus = (next: ConnectionStatus) => {
    if (status !== next) {
      status = next;
      opts.onStatusChange(next);
    }
  };

  const clearTimers = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
    if (staleTimer !== null) {
      clearTimer(staleTimer);
      staleTimer = null;
    }
  };

  const runSnapshot = async () => {
    if (stopped) return;
    try {
      await opts.fetchSnapshot();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg.includes("401") || msg.toLowerCase().includes("authentication")) {
        stop();
        opts.onUnauthorized();
      }
    }
  };

  const scheduleStaleCheck = () => {
    if (staleTimer !== null) clearTimer(staleTimer);
    if (stopped) return;
    staleTimer = setTimer(() => {
      if (stopped) return;
      if (now() - lastActivityMs >= SSE_STALE_MS) {
        handleDisconnect();
      } else {
        scheduleStaleCheck();
      }
    }, SSE_STALE_MS);
  };

  const startPolling = () => {
    if (pollTimer !== null || stopped) return;
    const tick = async () => {
      if (stopped) return;
      await runSnapshot();
      if (!stopped && status !== "Live") {
        pollTimer = setTimer(() => void tick(), POLL_INTERVAL_MS);
      } else {
        pollTimer = null;
      }
    };
    pollTimer = setTimer(() => void tick(), POLL_INTERVAL_MS);
  };

  const stopPolling = () => {
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (reconnectTimer !== null || stopped) return;
    const baseMs = Math.min(30000, 1000 * Math.pow(2, Math.min(5, failCount)));
    const jitterMs = Math.floor(rand() * 400);
    reconnectTimer = setTimer(() => {
      reconnectTimer = null;
      if (!stopped) openStream();
    }, baseMs + jitterMs);
  };

  const handleDisconnect = () => {
    if (stopped) return;
    opts.adapter.close();
    failCount += 1;
    if (disconnectStartedMs === null) {
      disconnectStartedMs = now();
    }
    const elapsed = now() - disconnectStartedMs;
    if (failCount >= POLL_ESCALATE_FAILURES || elapsed >= POLL_ESCALATE_MS) {
      setStatus("Polling");
    } else {
      setStatus("Reconnecting");
    }
    startPolling();
    scheduleReconnect();
  };

  const openStream = () => {
    if (stopped) return;
    opts.adapter.open({
      onOpen() {
        if (stopped) return;
        lastActivityMs = now();
        failCount = 0;
        disconnectStartedMs = null;
        stopPolling();
        setStatus("Live");
        scheduleStaleCheck();
        void runSnapshot();
      },
      onHeartbeat(serverTime) {
        if (stopped) return;
        lastActivityMs = now();
        if (serverTime) opts.onServerTime?.(serverTime);
        if (status !== "Live") {
          failCount = 0;
          disconnectStartedMs = null;
          stopPolling();
          setStatus("Live");
        }
        scheduleStaleCheck();
      },
      onEvent(ev) {
        if (stopped) return;
        lastActivityMs = now();
        if (ev.server_time) opts.onServerTime?.(ev.server_time);
        scheduleStaleCheck();
        void runSnapshot();
      },
      onError(code) {
        if (stopped) return;
        if (code === 401) {
          stop();
          opts.onUnauthorized();
          return;
        }
        handleDisconnect();
      },
    });
  };

  const start = () => {
    stopped = false;
    setStatus("Reconnecting");
    void runSnapshot();
    openStream();
  };

  const stop = () => {
    stopped = true;
    clearTimers();
    opts.adapter.close();
  };

  return {
    start,
    stop,
    getStatus: () => status,
  };
}
