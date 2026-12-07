import type { RenderEntry } from './types';

export type LiveTailStore = {
    get: (source?: RenderEntry) => RenderEntry | null;
    set: (entry: RenderEntry | null, source?: RenderEntry) => void;
    notify: () => void;
    subscribe: (listener: () => void) => () => void;
};

export const createLiveTailStore = (): LiveTailStore => {
    let current: RenderEntry | null = null;
    let sourceEntry: RenderEntry | undefined;
    const listeners = new Set<() => void>();
    return {
        get: (source) => source && source !== sourceEntry ? null : current,
        set: (entry, source) => {
            sourceEntry = source;
            current = entry;
        },
        notify: () => {
            for (const listener of listeners) listener();
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
};
