import {
  useTranslation,
  type PluginClientContext,
  type PluginComposerItemProps,
  type PluginSidebarItemProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useSyncExternalStore } from "react";
import {
  ASK_QUESTION_TIMELINE_KIND,
  COMPACT_TOOL_TIMELINE_KIND,
  FALLBACK_TIMELINE_KIND,
  SUBAGENT_LIST_TIMELINE_KIND,
  SUBAGENT_TIMELINE_KIND,
  UPDATE_STEPS_TIMELINE_KIND,
  askQuestionCardSchema,
  compactToolCardSchema,
  consoleOwnershipRpc,
  fallbackEventSchema,
  refreshAccountsRpc,
  subagentCardSchema,
  subagentCheckSchema,
  updateStepsCardSchema,
  type AccountSummary,
  type PendingQuestionInfo,
} from "../../shared/console/contracts";
import { observeAgents, type AgentObservation, type ObservedAgent } from "./agents";
import { ARTIFACTS_PANEL_ID, artifactsAttachmentSource, createArtifactsView } from "./artifacts";
import { ObservationContext } from "./bottom/ObservationContext";
import { openAccountsScreen } from "./bottom/navigation";
import { ComposerAccount } from "./composer";
import { externalConsoleStore } from "./externalConsole";
import { errorMessage, messages } from "./messages";
import { AskQuestionRow } from "./questions";
import { QuotaSidebarItem } from "./sidebar";
import { SUBAGENT_PANEL_ID, createSubagentViews } from "./subagents";
import { FallbackNote } from "./timeline";
import { CompactToolRow, LegacyUpdateStepsRow, UpdateStepsRow } from "./tools";
import { registerSubagentTransforms } from "./transform";
import { AccountsClientContext, registerAccountsClient, subscribeAccountRevisions } from "./useAccounts";

export interface RegisteredAntigravityConsole {
  readonly observation: AgentObservation;
  dispose(): void;
}

const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map();
const EMPTY_MEMBERS: readonly ObservedAgent[] = [];
const EMPTY_WORKSPACE_SUBAGENTS: ReadonlyMap<string, number> = new Map();
const EMPTY_WORKSPACE_QUESTIONS: ReadonlyMap<
  string,
  { count: number; firstAgentId: string; question: string }
> = new Map();

export function registerAntigravityConsoleClient(client: PluginClientContext): RegisteredAntigravityConsole {
  const unregisterAccountsClient = registerAccountsClient(client);
  const subagents = createSubagentViews(client);
  const artifacts = createArtifactsView(client);
  const title = messages.message("title");

  let disposed = false;
  let activeObservation: AgentObservation | null = null;
  let activeUnsub: (() => void) | null = null;
  const proxyListeners = new Set<() => void>();
  const toastPresenters = new Set<(message: string) => void>();
  let exclusiveCleanups: Array<() => void> = [];
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;

  const emitProxy = () => {
    for (const listener of proxyListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  };

  const observationProxy: AgentObservation = {
    useNotifications() {
      const toast = useToast();
      useEffect(() => {
        const show = (message: string) => toast.show(message);
        toastPresenters.add(show);
        return () => {
          toastPresenters.delete(show);
        };
      }, [toast]);
    },
    notify(message: string) {
      if (activeObservation) {
        activeObservation.notify(message);
        return;
      }
      for (const show of toastPresenters) {
        show(message);
        return;
      }
    },
    counts: () => activeObservation?.counts() ?? EMPTY_COUNTS,
    members: () => activeObservation?.members() ?? EMPTY_MEMBERS,
    workspaceRunningSubagents: () =>
      activeObservation?.workspaceRunningSubagents() ?? EMPTY_WORKSPACE_SUBAGENTS,
    workspacePendingQuestions: () =>
      activeObservation?.workspacePendingQuestions() ?? EMPTY_WORKSPACE_QUESTIONS,
    pendingQuestionAgents: () =>
      activeObservation?.pendingQuestionAgents() ??
      ([] as Array<{
        agentId: string;
        workspaceId: string | null;
        title: string | null;
        info: PendingQuestionInfo;
      }>),
    activeConversationIds: () => activeObservation?.activeConversationIds() ?? [],
    subscribe(listener: () => void) {
      proxyListeners.add(listener);
      return () => {
        proxyListeners.delete(listener);
      };
    },
    refreshContext: () => activeObservation?.refreshContext() ?? Promise.resolve(),
    syncTasksSoon: () => {
      activeObservation?.syncTasksSoon();
    },
    switchTo: (agentId: string, account: AccountSummary, when: "now" | "after-turn") =>
      activeObservation?.switchTo(agentId, account, when) ?? Promise.resolve(),
    cancelScheduledSwitch: (agentId: string) =>
      activeObservation?.cancelScheduledSwitch(agentId) ?? Promise.resolve(),
    scheduledSwitchFor: (agentId: string) => activeObservation?.scheduledSwitchFor(agentId) ?? null,
    switchingTargetFor: (agentId: string) => activeObservation?.switchingTargetFor(agentId) ?? null,
    optimisticAccountFor: (agentId: string) => activeObservation?.optimisticAccountFor(agentId) ?? null,
    openAccountsScreen: (conversationId?: string | null) =>
      openAccountsScreen(client, conversationId),
    stop() {
      unmountExclusiveUi();
    },
  };

  function Sidebar(props: PluginSidebarItemProps) {
    observationProxy.useNotifications();
    return (
      <AccountsClientContext.Provider value={client}>
        <QuotaSidebarItem {...props} />
      </AccountsClientContext.Provider>
    );
  }
  function AccountComposerItem(props: PluginComposerItemProps) {
    observationProxy.useNotifications();
    const external = useSyncExternalStore(
      externalConsoleStore.subscribe,
      externalConsoleStore.getSnapshot,
    );
    if (external.active) return null;
    return (
      <AccountsClientContext.Provider value={client}>
        <ObservationContext.Provider value={observationProxy}>
          <ComposerAccount {...props} />
        </ObservationContext.Provider>
      </AccountsClientContext.Provider>
    );
  }
  const removeAccountComposerItem = client.addComposerItem({
    id: "account",
    Component: AccountComposerItem,
  });
  function SubagentsWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const { t } = useTranslation(messages);
    const byWorkspace = useSyncExternalStore(
      observationProxy.subscribe,
      observationProxy.workspaceRunningSubagents,
    );
    const running = byWorkspace.get(workspaceId) ?? 0;
    if (!running) return null;
    return <WorkspaceRowBadge icon="Bot" tone="info" label={t("subagents.workspaceBadge", { count: running })} />;
  }
  function PendingQuestionsWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const { t } = useTranslation(messages);
    const pendingByWs = useSyncExternalStore(
      observationProxy.subscribe,
      observationProxy.workspacePendingQuestions,
    );
    const entry = pendingByWs.get(workspaceId);
    if (!entry) return null;
    return (
      <WorkspaceRowBadge
        icon="CircleHelp"
        tone="warning"
        label={t("questions.workspaceBadge", { count: entry.count })}
      />
    );
  }

  function unmountExclusiveUi() {
    if (activeUnsub) {
      try {
        activeUnsub();
      } catch {
        // ignore
      }
      activeUnsub = null;
    }
    if (activeObservation) {
      try {
        activeObservation.stop();
      } catch {
        // ignore
      }
      activeObservation = null;
    }
    for (const remove of exclusiveCleanups.splice(0)) {
      try {
        remove();
      } catch {
        // ignore teardown races
      }
    }
    emitProxy();
  }

  function mountExclusiveUi() {
    if (disposed || exclusiveCleanups.length > 0) return;
    activeObservation = observeAgents(client, subagents.SubagentsPopover);
    activeUnsub = activeObservation.subscribe(emitProxy);
    exclusiveCleanups = [
      client.addSidebarFooterItem({ id: "accounts", title, Component: Sidebar }),
      client.addWorkspaceRowBadgeItem({
        id: "running-subagents",
        title: messages.message("subagents.title"),
        icon: "Bot",
        Component: SubagentsWorkspaceBadge,
      }),
      client.addWorkspaceRowBadgeItem({
        id: "pending-questions",
        title: messages.message("questions.badgeTitle"),
        icon: "CircleHelp",
        Component: PendingQuestionsWorkspaceBadge,
      }),
      client.addCommandCenterItem({
        id: "refresh-quotas",
        title: messages.message("commandRefresh"),
        icon: "RefreshCw",
        context: "global",
        onSelect: async ({ rpc }) => {
          try {
            await rpc(refreshAccountsRpc, { async: true });
            observationProxy.notify(client.i18n.t(messages, "commandRefreshed"));
          } catch (error) {
            observationProxy.notify(errorMessage(error));
          }
        },
      }),
      client.addCommandCenterItem({
        id: "jump-pending-question",
        title: messages.message("questions.commandJump"),
        icon: "CircleHelp",
        context: "global",
        onSelect: async ({ composers }) => {
          const pending = observationProxy.pendingQuestionAgents();
          const first = pending[0];
          if (!first) {
            observationProxy.notify(client.i18n.t(messages, "questions.commandNone"));
            return;
          }
          const composer = composers({ agentId: first.agentId })[0];
          if (composer) {
            try {
              await composer.focus();
              return;
            } catch {
              // Fall through to toast notice.
            }
          }
          observationProxy.notify(
            client.i18n.t(messages, "questions.commandFound", {
              title: first.title?.trim() || first.agentId.slice(0, 12),
              question: first.info.question,
            }),
          );
        },
      }),
      client.addCommandCenterItem({
        id: "open-artifacts",
        title: messages.message("artifacts.commandOpen"),
        icon: "FileStack",
        context: "agent",
        onSelect: ({ openPanel }) => openPanel(ARTIFACTS_PANEL_ID),
      }),
      client.addAttachmentSource(artifactsAttachmentSource),
      client.addTimelineRenderer({
        kind: FALLBACK_TIMELINE_KIND,
        version: 1,
        schema: fallbackEventSchema,
        Component: FallbackNote,
      }),
      client.addTimelineRenderer({
        kind: SUBAGENT_TIMELINE_KIND,
        version: 1,
        schema: subagentCardSchema,
        Component: subagents.SubagentCardRow,
      }),
      client.addTimelineRenderer({
        kind: SUBAGENT_LIST_TIMELINE_KIND,
        version: 1,
        schema: subagentCheckSchema,
        Component: subagents.SubagentCheckRow,
      }),
      client.addTimelineRenderer({
        kind: ASK_QUESTION_TIMELINE_KIND,
        version: 1,
        schema: askQuestionCardSchema,
        Component: AskQuestionRow,
      }),
      client.addTimelineRenderer({
        kind: UPDATE_STEPS_TIMELINE_KIND,
        version: 1,
        schema: updateStepsCardSchema,
        Component: LegacyUpdateStepsRow,
      }),
      client.addTimelineRenderer({
        kind: UPDATE_STEPS_TIMELINE_KIND,
        version: 2,
        schema: updateStepsCardSchema,
        Component: UpdateStepsRow,
      }),
      client.addTimelineRenderer({
        kind: COMPACT_TOOL_TIMELINE_KIND,
        version: 1,
        schema: compactToolCardSchema,
        Component: CompactToolRow,
      }),
      registerSubagentTransforms(client, { onStepsToolSeen: observationProxy.syncTasksSoon }),
      client.addAgentPanel({
        id: SUBAGENT_PANEL_ID,
        title: messages.message("subagents.title"),
        icon: "Bot",
        Component: subagents.SubagentsPanel,
      }),
      client.addAgentPanel({
        id: ARTIFACTS_PANEL_ID,
        title: messages.message("artifacts.title"),
        icon: "FileStack",
        Component: artifacts.ArtifactsPanel,
      }),
    ];
    emitProxy();
  }

  let syncInFlight = false;
  const syncOwnership = async () => {
    if (disposed || syncInFlight) return;
    syncInFlight = true;
    try {
      const status = await client.rpc(consoleOwnershipRpc, {});
      if (disposed) return;
      retryAttempt = 0;
      externalConsoleStore.setStatus(status);
      if (status.active) {
        unmountExclusiveUi();
      } else {
        mountExclusiveUi();
      }
    } catch {
      if (disposed) return;
      retryAttempt += 1;
      const delayMs = Math.min(15_000, 1_500 * retryAttempt);
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void syncOwnership();
        }, delayMs);
      }
    } finally {
      syncInFlight = false;
    }
  };

  const stopRevisionWatch = subscribeAccountRevisions(client, () => {
    void syncOwnership();
  });

  // Immediately probe whether an external antigravity-accounts plugin is enabled on this daemon.
  void syncOwnership();

  return {
    observation: observationProxy,
    dispose() {
      disposed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      stopRevisionWatch();
      try {
        removeAccountComposerItem();
      } catch {
        // ignore teardown races
      }
      unmountExclusiveUi();
      externalConsoleStore.reset();
      unregisterAccountsClient();
      proxyListeners.clear();
      toastPresenters.clear();
    },
  };
}
