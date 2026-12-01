/**
 * Open/closed state of the transcript's collapsibles, kept outside the rows.
 *
 * The transcript mounts only the units around the viewport. A row that scrolls
 * out unmounts, and its local `useState` would come back reset — the reader's
 * manually opened work section or thinking block would collapse on its own
 * after a scroll. The state therefore lives in one store owned by the
 * transcript and is keyed by the row's stable identity (conversation + entry
 * index + step), so a remount restores exactly what the reader left.
 *
 * `touched` records that the user made a choice: the automatic rules (a
 * finished turn collapses, a finished thinking block collapses) must not
 * override it.
 */
import { createContext, useCallback, useContext, useState } from "react";

export interface DisclosureEntry {
  open: boolean;
  touched: boolean;
}

export interface DisclosureStore {
  get(key: string): DisclosureEntry | undefined;
  set(key: string, entry: DisclosureEntry): void;
}

export interface DisclosureScope {
  store: DisclosureStore;
  /** The conversation this transcript is showing; scopes the keys. */
  prefix: string;
}

export function createDisclosureStore(): DisclosureStore {
  const entries = new Map<string, DisclosureEntry>();
  return {
    get: (key) => entries.get(key),
    set: (key, entry) => {
      entries.set(key, entry);
    },
  };
}

export const DisclosureContext = createContext<DisclosureScope | null>(null);

export interface Disclosure {
  open: boolean;
  touched: boolean;
  /** The user's toggle (or an automatic rule): `touched` says which. */
  update: (open: boolean, touched?: boolean) => void;
}

/**
 * The state of one collapsible. `suffix` is the row's identity inside the
 * conversation (`12:work`, `12:tool:call_1`).
 */
export function useDisclosure(suffix: string, initialOpen: boolean): Disclosure {
  const scope = useContext(DisclosureContext);
  const key = scope ? `${scope.prefix}:${suffix}` : suffix;
  // The key changes only when the row is a different row, in which case React
  // remounts the component (the unit keys carry the conversation).
  const [state, setState] = useState<DisclosureEntry>(
    () => scope?.store.get(key) ?? { open: initialOpen, touched: false },
  );
  const update = useCallback(
    (open: boolean, touched = state.touched) => {
      setState((current) =>
        current.open === open && current.touched === touched ? current : { open, touched },
      );
      scope?.store.set(key, { open, touched });
    },
    [key, scope, state.touched],
  );
  return { open: state.open, touched: state.touched, update };
}
