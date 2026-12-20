import type { PluginClientContext } from "@getpaseo/plugin/client";
import { observeAgents } from "./client/agents";
import {
  ContextBreakdownPopover,
  createSessionStatsComposerItem,
  createSessionStatsPopover,
} from "./client/session-popover";
import { sessionStatsLeaseRpc } from "./shared/lease";

const LEASE_POLL_MS = 20_000;

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  const SessionStatsPopover = createSessionStatsPopover();

  let leaseActive = false;
  let stopObserving: (() => void) | null = null;
  let disposed = false;
  const leaseListeners = new Set<() => void>();

  const emitLease = () => {
    for (const listener of leaseListeners) listener();
  };

  const setLeaseActive = (next: boolean) => {
    if (leaseActive === next) return;
    leaseActive = next;
    if (next) {
      if (!stopObserving && !disposed) {
        stopObserving = observeAgents(client, {
          SessionStatsPopover,
          ContextBreakdownPopover,
        });
      }
    } else if (stopObserving) {
      try {
        stopObserving();
      } catch {
        /* ignore host teardown races */
      }
      stopObserving = null;
    }
    emitLease();
  };

  const SessionStatsComposerItem = createSessionStatsComposerItem(
    client,
    () => leaseActive,
    (listener) => {
      leaseListeners.add(listener);
      return () => {
        leaseListeners.delete(listener);
      };
    },
  );

  cleanups.push(
    client.addComposerItem({
      id: "session-stats",
      Component: SessionStatsComposerItem,
    }),
  );

  const checkLease = async () => {
    if (disposed) return;
    try {
      const result = await client.rpc(sessionStatsLeaseRpc, {});
      if (!disposed) {
        setLeaseActive(result.isOwner);
      }
    } catch {
      // On transient RPC failure, keep current state rather than flickering UI.
    }
  };

  void checkLease();
  const leaseTimer = setInterval(() => {
    void checkLease();
  }, LEASE_POLL_MS);

  return () => {
    disposed = true;
    clearInterval(leaseTimer);
    setLeaseActive(false);
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        /* ignore host teardown races */
      }
    }
  };
}
