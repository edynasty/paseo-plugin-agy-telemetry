import type { AccountSummary, StatsRange } from "../../shared/console/contracts";

type Slot = Pick<AccountSummary, "kind" | "isDefaultForNewAgents" | "email" | "status">;
interface AccountFilter {
  accountId: string | null;
  userPickedAccount: boolean;
  observedAt: number;
}

export function signedInDefaultProfileEmail(slots: readonly Slot[]): string | null {
  return slots.find(slot => slot.kind === "profile" && slot.isDefaultForNewAgents && slot.status === "signed-in")
    ?.email?.trim().toLowerCase() || null;
}

export function initialAccountFilter(_slots: readonly Slot[]): AccountFilter {
  return {
    accountId: null,
    userPickedAccount: false,
    observedAt: -1,
  };
}

type Action =
  | { type: "pick"; accountId: string | null }
  | { type: "sync"; activeEmail: string | null; multiple: boolean; observedAt: number };

export function updateAccountFilter(state: AccountFilter, action: Action): AccountFilter {
  if (action.type === "pick") return { ...state, accountId: action.accountId, userPickedAccount: true };
  // Default to "all accounts" (null) unless the user explicitly picked one.
  if (state.userPickedAccount || action.observedAt < state.observedAt) return state;
  if (state.accountId === null && state.observedAt === action.observedAt) return state;
  return { accountId: null, userPickedAccount: false, observedAt: action.observedAt };
}

/** Weekly reset times belong to a specific login. Keep previous figures on screen but wait for its new period. */
export function canShowUsagePeriod(selected: StatsRange, received: StatsRange | undefined, placeholder: boolean): boolean {
  return selected === received && (selected !== "weekly" || !placeholder);
}
