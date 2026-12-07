import type { ToolInput } from "./model"
import { optionalText } from "./toolInputSchemas"

export const MAX_COMMAND_LENGTH = 100

export function commandDescription(input: ToolInput | undefined, field: "command" | "cmd") {
  const command = optionalText.parse(input?.[field])
  return command ? { kind: "text" as const, value: command.split("\n")[0].slice(0, MAX_COMMAND_LENGTH) } : null
}
