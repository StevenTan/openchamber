import type { SessionMessageInfo } from "@opencode/client"
import { getRuntimeKey } from "@/lib/runtime-switch"
import { isOpencodeNotFound } from "./api-error"
import { readMessageThroughAncestors } from "./message-ownership"
import { projectMessages, projectOpenCodeCheckpoint } from "./projection"

export function createMessageReader(
  read: (sessionID: string, messageID: string, directory?: string | null) => Promise<SessionMessageInfo>,
  parent: (sessionID: string, directory: string) => Promise<string | undefined>,
) {
  const project = (info: SessionMessageInfo, id: string) => {
    const [projected] = projectMessages([info], id)
    return { info: projected.message, parts: projected.parts }
  }
  return {
    async getCheckpoint(id: string, messageID: string, directory?: string | null) {
      return projectOpenCodeCheckpoint(await read(id, messageID, directory))
    },
    async getSessionMessage(id: string, messageID: string, directory?: string | null) {
      return project(await read(id, messageID, directory), id)
    },
    async getToolContentMessage(id: string, messageID: string, directory: string) {
      const runtimeKey = getRuntimeKey()
      const info = await readMessageThroughAncestors(id, {
        readMessage: sessionID => read(sessionID, messageID, directory),
        readParentID: sessionID => parent(sessionID, directory),
        isNotFound: isOpencodeNotFound,
        isCurrent: () => getRuntimeKey() === runtimeKey,
      })
      return project(info, id)
    },
  }
}
