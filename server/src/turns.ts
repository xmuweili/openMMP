/** A request that cannot be answered, in words the caller may see. Any other error is ours, and stays in the log. */
export class RequestError extends Error {}

/**
 * Runs work one piece at a time, because a small machine has room for one heavy
 * query and the connections are shared with the SDK's traffic. Each app may only
 * have a few waiting, so that it cannot keep the others out for long.
 */
export class Turns {
  readonly #limit: number
  readonly #waiting = new Map<string, number>()
  #last: Promise<unknown> = Promise.resolve()

  constructor(limit: number) {
    this.#limit = limit
  }

  async run<T>(appId: string, work: () => Promise<T>): Promise<T> {
    const waiting = this.#waiting.get(appId) ?? 0
    if (waiting >= this.#limit) throw new RequestError('too many requests at once; wait for the others and try again')
    this.#waiting.set(appId, waiting + 1)
    const result = this.#last.then(work)
    this.#last = result.catch(() => {})
    try {
      return await result
    } finally {
      const left = this.#waiting.get(appId)! - 1
      if (left) this.#waiting.set(appId, left)
      else this.#waiting.delete(appId)
    }
  }
}
