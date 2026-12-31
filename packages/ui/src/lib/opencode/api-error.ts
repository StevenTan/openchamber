import { ConversationApiError as OpencodeApiError } from '../agent/api-error'

export { OpencodeApiError }

export const isOpencodeNotFound = (error: unknown): boolean =>
  error instanceof OpencodeApiError && error.status === 404
