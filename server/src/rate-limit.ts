/**
 * Fixed-window counter held in memory. Enough for one process; a restart or a
 * second process only makes the limit looser.
 */
export class RateLimit {
  readonly #limit: number
  readonly #windowMs: number
  #counts = new Map<string, number>()
  #resetAt = 0

  constructor(limit: number, windowMs = 60_000) {
    this.#limit = limit
    this.#windowMs = windowMs
  }

  allow(key: string, now = Date.now()): boolean {
    if (now >= this.#resetAt) {
      this.#counts.clear()
      this.#resetAt = now + this.#windowMs
    }
    const count = (this.#counts.get(key) ?? 0) + 1
    this.#counts.set(key, count)
    return count <= this.#limit
  }
}
