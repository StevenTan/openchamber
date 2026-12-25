import { z } from "zod"
import type { ToolInput, ToolState } from "./model"
import { optionalText } from "./toolInputSchemas"

const storeKey = z.string().optional().catch(undefined)

export function directToolName(called: string): string {
  return called.replaceAll(".", "_")
}

export function activityToolName(tool: string): string {
  return tool.replace(/^runtime\./, "").replace(/^mcp_/, "").replace(/:\d+$/, "")
}

export function temporaryDataDetail(tool: string, state: ToolState): string | undefined {
  const name = directToolName(activityToolName(tool)).replace(/^openchamber_commands_/, "")
  if (name !== "store" && name !== "load" && name !== "delete_store") return undefined
  const { description } = state.input
  const key = storeKey.parse(state.input.key)
  if (key === undefined) return undefined
  const note = optionalText.parse(name === "load" && "metadata" in state ? state.metadata?.storeDescription ?? description : description)
  const label = key.trim() === key && key ? key : JSON.stringify(key)
  return note ? `${label} · ${note}` : label
}

export function executeSummary(input: ToolInput | undefined): string | undefined {
  return optionalText.parse(input?.summary) ?? optionalText.parse(input?.toolSummary)
}
