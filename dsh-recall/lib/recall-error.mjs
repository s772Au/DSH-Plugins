/**
 * Shared error type and helpers for the recall modules.
 */

/** Expected, user-facing failures with a stable code. */
export class RecallError extends Error {
  /**
   * @param {string} code stable classification
   * @param {string} message model- and human-readable explanation
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options) {
    super(message, options)
    this.name = 'RecallError'
    this.code = code
  }
}

/** Best-effort message text of any thrown value. */
export function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}
