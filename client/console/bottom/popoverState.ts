import { useSyncExternalStore } from "react";

let activePopoverKey: string | null = null;
let activePopoverOwner: symbol | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getActivePopoverKey(): string | null {
  return activePopoverKey;
}

export function isPopoverOpen(key: string, owner?: symbol): boolean {
  return activePopoverKey === key && (owner === undefined || activePopoverOwner === owner);
}

export function openPopover(key: string, owner?: symbol): void {
  const nextOwner = owner ?? null;
  if (activePopoverKey === key && activePopoverOwner === nextOwner) return;
  activePopoverKey = key;
  activePopoverOwner = nextOwner;
  emit();
}

export function closePopover(key?: string, owner?: symbol): void {
  if (key !== undefined && activePopoverKey !== key) return;
  if (owner !== undefined && activePopoverOwner !== owner) return;
  if (activePopoverKey === null && activePopoverOwner === null) return;
  activePopoverKey = null;
  activePopoverOwner = null;
  emit();
}

export function usePopoverOpen(key: string, owner?: symbol): boolean {
  return useSyncExternalStore(subscribe, () => isPopoverOpen(key, owner));
}
