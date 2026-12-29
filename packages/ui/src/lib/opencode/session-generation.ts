import type { OpenCodeClient } from "@opencode/client"
import { SESSION_PREDICTION_PROMPT, type PredictionTarget } from "../sessionPrediction"

export type SessionPrompt = string | { prediction: PredictionTarget["trigger"] }

export async function generateSessionText(client: OpenCodeClient, sessionID: string, input: SessionPrompt, signal?: AbortSignal) {
  const prompt = typeof input === "string" ? input : SESSION_PREDICTION_PROMPT
  const headers = typeof input === "string" ? undefined : { "x-openchamber-composer-prediction": input.prediction }
  const result = await client.session.generate({ sessionID, prompt }, { signal, headers })
  return result.text
}
