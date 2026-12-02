import { runtimeFetch } from '../runtime-fetch'
import { TUNNEL_PARSE_BASE } from '../relay/tunnel-payloads'
import { clearOpenCodeTrustPause, isDeliberateOpenCodeRequest, openCodeTrustRefusalDirectory, requestOpenCodeTrust } from '../opencodeTrust'
import { RuntimeRoutingResponseError } from './api-error'

const OPENS_LOCATION = /\/api\/(?:agent|provider|config|conversation-runtime\/configuration)$/
type ConversationFetchOptions = { directory?: string; requestTimeoutMs?: number }

const validateRuntimeResponse = (response: Response): Response => {
  const unavailable = response.headers.get('x-openchamber-error') === 'runtime-unavailable'
  const html = response.ok && (response.headers.get('content-type') ?? '').toLowerCase().includes('text/html')
  if (!unavailable && !html) return response
  void response.body?.cancel().catch(() => undefined)
  throw new RuntimeRoutingResponseError(response.status, unavailable
    ? 'runtime_unavailable'
    : 'the runtime returned a web page instead of an API response')
}

type AbortSignalConstructorWithTimeout = typeof AbortSignal & {
  timeout?: (milliseconds: number) => AbortSignal
}

export const createTimeoutSignal = (timeoutMs: number) => {
  const abortSignal = typeof AbortSignal !== "undefined" ? (AbortSignal as AbortSignalConstructorWithTimeout) : undefined
  if (typeof abortSignal?.timeout === "function") {
    return { signal: abortSignal.timeout(timeoutMs), cleanup: () => undefined }
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timeoutId),
  }
}

// external: #2470 Half-open reads can hold bootstrap slots indefinitely; non-streaming reads have a deadline.
const OPENCODE_REQUEST_TIMEOUT_MS = 30_000

// external: #6366 Usage aggregation can take minutes on large histories and uses the proxy deadline.
const OPENCODE_STATS_REQUEST_TIMEOUT_MS = 4 * 60_000

const isEventStreamUrl = (url: URL): boolean => url.pathname.endsWith("/event") || url.pathname.endsWith("/log")
const isUsageStatsUrl = (url: URL): boolean => url.pathname.endsWith("/experimental/session/stats")

const requestUrlOf = (input: string | URL | Request): URL => (
  input instanceof URL ? input : new URL(input instanceof Request ? input.url : input, TUNNEL_PARSE_BASE)
)

const requestMethodOf = (input: string | URL | Request, init?: RequestInit): string => (
  String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
)

export const createConversationFetch = (config: ConversationFetchOptions): typeof fetch => {
  const requestTimeoutMs = config.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS
  const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = requestUrlOf(input)
    if (isEventStreamUrl(url) || requestMethodOf(input, init) === "POST") {
      return validateRuntimeResponse(await runtimeFetch(input, init))
    }
    const timeoutMs = isUsageStatsUrl(url) ? OPENCODE_STATS_REQUEST_TIMEOUT_MS : requestTimeoutMs
    const timeout = createTimeoutSignal(timeoutMs)
    const callerSignal = init?.signal !== undefined
      ? init.signal
      : input instanceof Request ? input.signal : undefined
    const supportsAny = typeof AbortSignal !== "undefined" && typeof (AbortSignal as { any?: unknown }).any === "function"
    let signal: AbortSignal
    let detachFallback: (() => void) | null = null
    if (callerSignal && supportsAny) {
      signal = (AbortSignal as typeof AbortSignal & { any: (signals: AbortSignal[]) => AbortSignal }).any([
        callerSignal,
        timeout.signal,
      ])
    } else if (callerSignal) {
      const controller = new AbortController()
      const abortFromCaller = () => controller.abort(callerSignal.reason)
      const abortFromTimeout = () => controller.abort(timeout.signal.reason)
      if (callerSignal.aborted) {
        abortFromCaller()
      } else if (timeout.signal.aborted) {
        abortFromTimeout()
      } else {
        callerSignal.addEventListener("abort", abortFromCaller, { once: true })
        timeout.signal.addEventListener("abort", abortFromTimeout, { once: true })
        detachFallback = () => {
          callerSignal.removeEventListener("abort", abortFromCaller)
          timeout.signal.removeEventListener("abort", abortFromTimeout)
        }
      }
      signal = controller.signal
    } else {
      signal = timeout.signal
    }
    const cleanup = () => {
      detachFallback?.()
      timeout.cleanup()
    }
    let responseHasBody = false
    try {
      const response = await runtimeFetch(input, { ...init, signal })
      validateRuntimeResponse(response)
      responseHasBody = response.body !== null
      return response
    } catch (error) {
      if (timeout.signal.aborted && !callerSignal?.aborted) {
        throw new Error(`OpenCode request timed out after ${timeoutMs}ms`)
      }
      throw error
    } finally {
      if (!responseHasBody || signal.aborted) cleanup()
      else signal.addEventListener("abort", cleanup, { once: true })
    }
  }
  return async (input: string | URL | Request, init?: RequestInit) => {
      const retryInput = input instanceof Request ? input.clone() : input
      const response = await send(input, init)
      if (response.ok && config.directory && OPENS_LOCATION.test(requestUrlOf(input).pathname)) {
        clearOpenCodeTrustPause(config.directory)
      }
      const directory = await openCodeTrustRefusalDirectory(response)
      if (!directory) return response
      const deliberate = isDeliberateOpenCodeRequest(requestMethodOf(input, init), requestUrlOf(input).pathname.replace(/^\/api\/conversations(?=\/|$)/, "/api/session"))
      const trusted = await requestOpenCodeTrust(directory, { deliberate, alias: config.directory })
      if (!trusted) return response
      void response.body?.cancel().catch(() => undefined)
      return send(retryInput, init)
  }
}

