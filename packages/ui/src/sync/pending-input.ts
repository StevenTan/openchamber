import { conversationClient } from "@/lib/agent/active"
import type { ContextCarrierPart } from "@/lib/messages/contextParts"
import type { Part } from "@/lib/opencode/model"
import { captureRuntimeInstance } from "@/lib/runtime-switch"
import type { ChildStoreManager } from "./child-store"

export async function withdrawPendingInput(
  sessionId: string,
  messageId: string,
  { store, directory }: { store: ReturnType<ChildStoreManager["ensureChild"]>; directory?: string },
  restoreUserDraft: (id: string, directory: string | undefined, parts: readonly Part[], context: readonly ContextCarrierPart[]) => void,
): Promise<boolean> {
  const local = store.getState().message[sessionId]?.find(message => message.id === messageId)
  if (local && local.role !== "user") return false
  const isCurrentRuntime = captureRuntimeInstance()
  const inbox = await conversationClient.getSessionInbox(sessionId, directory)
  if (!isCurrentRuntime()) throw new Error("Runtime changed while reading pending input.")
  const target = inbox.find(item => item.info.id === messageId && item.info.role === "user")
  if (!target) return false
  const parts = target.parts ?? store.getState().part[messageId] ?? []
  const context = inbox.filter(item => item.info.role === "synthetic" && item.info.metadata?.openchamberPromptID === messageId)
  const cancel = async (id: string) => {
    await conversationClient.cancelSessionInbox(sessionId, id, directory)
    if (!isCurrentRuntime()) throw new Error("Runtime changed while withdrawing pending input.")
  }
  const remove = (ids: string[]) => {
    store.setState(current => {
      const part = { ...current.part }
      for (const id of ids) delete part[id]
      const messages = (current.message[sessionId] ?? []).filter(message => !ids.includes(message.id))
      return { message: { ...current.message, [sessionId]: messages }, part }
    })
  }
  await cancel(messageId)
  restoreUserDraft(sessionId, directory, parts, context.map(item => item.info))
  const contextIDs = context.map(item => item.info.id)
  if (target.delivery) {
    remove([messageId])
    await Promise.all(contextIDs.map(async id => {
      await cancel(id)
      remove([id])
    }))
  } else {
    remove([messageId, ...contextIDs])
  }
  return true
}
