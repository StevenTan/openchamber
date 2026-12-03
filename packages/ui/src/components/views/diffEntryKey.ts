export const diffEntryKey = (entry: { path: string; entryKey?: string }): string => entry.entryKey ?? entry.path;
