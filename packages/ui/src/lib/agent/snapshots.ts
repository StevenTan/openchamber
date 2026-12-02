import type { RuntimeSnapshot } from './runtime'
import { getSessionBackend } from './registry'

export const snapshotCoversSession = (snapshot: RuntimeSnapshot<unknown>, sessionID: string): boolean =>
  !snapshot.unavailableBackends.includes(getSessionBackend(sessionID).id)

export function mergeStatusSnapshot<T>(snapshot: RuntimeSnapshot<Record<string, T>>, current: Record<string, T>) {
  return { ...Object.fromEntries(Object.entries(current).filter(([id]) => !snapshotCoversSession(snapshot, id))), ...snapshot.data }
}

export function mergeRequestSnapshot<T extends { sessionID: string }>(snapshot: RuntimeSnapshot<T[]>, current: Record<string, T[]>): T[] {
  return [...Object.entries(current).flatMap(([id, requests]) => snapshotCoversSession(snapshot, id) ? [] : requests), ...snapshot.data]
}
