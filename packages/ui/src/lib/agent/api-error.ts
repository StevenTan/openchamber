import { STATUS_BY_TAG } from '@openchamber/sdk/conversations/errors'
import { z } from 'zod'
import { isAmbiguousTransportFailure, markAmbiguousTransportFailure, markDefiniteTransportFailure } from '../relay/transport-error'

export class ConversationApiError extends Error {
  readonly operation: string
  readonly status: number | undefined
  readonly tag: string | undefined
  readonly detail: string
  readonly ref: string | undefined

  constructor(operation: string, message: string, options: { status?: number; tag?: string; ref?: string; cause?: unknown }) {
    super(`${operation} failed${options.status ? ` (${options.status})` : ""}: ${message}`, { cause: options.cause })
    this.name = "ConversationApiError"
    this.operation = operation
    this.status = options.status
    this.tag = options.tag
    this.detail = message
    this.ref = options.ref
  }
}

export class RuntimeRoutingResponseError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'RuntimeRoutingResponseError'
  }
}

const taggedErrorSchema = z.object({ _tag: z.string(), message: z.string().optional(), ref: z.string().optional() })

export function normalizeConversationError(operation: string, cause: unknown): ConversationApiError {
  if (cause instanceof ConversationApiError) return cause
  if (cause instanceof RuntimeRoutingResponseError) return markDefiniteTransportFailure(new ConversationApiError(operation, cause.message, { status: cause.status, cause }))
  const tagged = taggedErrorSchema.safeParse(cause)
  if (tagged.success) {
    return new ConversationApiError(operation, tagged.data.message ?? tagged.data._tag, {
      status: STATUS_BY_TAG.get(tagged.data._tag),
      tag: tagged.data._tag,
      ref: tagged.data.ref,
      cause,
    })
  }
  if (cause instanceof Error) {
    const wrapped = new ConversationApiError(operation, cause.message, { cause })
    if (isAmbiguousTransportFailure(cause)) markAmbiguousTransportFailure(wrapped)
    return wrapped
  }
  return new ConversationApiError(operation, String(cause), { cause })
}

export class AgentUnavailableError extends Error {
  constructor(readonly agent: string, readonly directory: string | undefined) {
    super(`Agent '${agent}' is not available in ${directory ?? "the session's folder"}`)
    this.name = "AgentUnavailableError"
  }
}
