const MASK = '[redacted]'
// Shorter values would mask ordinary text and are not secrets worth the name.
const MIN_LENGTH = 4

/** Masks exact secret values wherever they appear in logs, events and pages. */
export class Redactor {
  private values = new Set<string>()
  private sorted: string[] = []

  add(value: string | undefined | null): void {
    if (!value) return
    // A value pasted or read with a trailing newline is often used, and printed, without it.
    const trimmed = value.trim()
    if (trimmed !== value) this.add(trimmed)
    if (value.length < MIN_LENGTH || this.values.has(value)) return
    this.values.add(value)
    // Longest first, so a secret that contains another one is masked whole.
    this.sorted = [...this.values].sort((a, b) => b.length - a.length)
  }

  get size(): number {
    return this.values.size
  }

  redact(text: string): string {
    let out = text
    for (const value of this.sorted) {
      if (out.includes(value)) out = out.split(value).join(MASK)
    }
    return out
  }

  /** True when the text contains a known secret value. */
  matches(text: string): boolean {
    return this.sorted.some((value) => text.includes(value))
  }

  /** Byte patterns of the known values, for scanning file content. */
  patterns(): Buffer[] {
    return this.sorted.map((value) => Buffer.from(value))
  }

  /** Redacts every string inside a JSON-like value, keys included. */
  redactDeep<T>(value: T): T {
    if (this.sorted.length === 0) return value
    return this.walk(value) as T
  }

  private walk(value: unknown): unknown {
    if (typeof value === 'string') return this.redact(value)
    if (Array.isArray(value)) return value.map((item) => this.walk(item))
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [this.redact(key), this.walk(item)]),
      )
    }
    return value
  }
}
