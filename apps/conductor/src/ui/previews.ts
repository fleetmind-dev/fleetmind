import { ArtifactPreview } from '@fleetmind/protocol'
import type { Conductor } from '../conductor.js'

type Entry =
  | { state: 'ready'; preview: ArtifactPreview }
  | { state: 'pending' | 'failed'; at: number }

const RETRY_MS = 60_000
/** Previews kept in memory; the oldest go first. */
const MAX_ENTRIES = 500

/**
 * Previews for the artifacts screen (PLAN 5.18): asked of the node that keeps the file, once per
 * version of it, and kept in memory. A screen never waits for one: it shows what is here and asks
 * for the rest, and its next refresh shows what came back.
 */
export class Previews {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly c: Conductor) {}

  /** The preview of one artifact if it is here; otherwise asks for it and returns undefined. */
  get(artifactId: string, sha256: string | undefined, home: string): ArtifactPreview | undefined {
    const key = `${artifactId}:${sha256 ?? ''}`
    const entry = this.entries.get(key)
    if (entry?.state === 'ready') return entry.preview
    const now = this.c.store.now()
    if (entry && (entry.state === 'pending' || now - entry.at < RETRY_MS)) return undefined
    const node = this.c.store.nodeByLabel(home)
    if (!node || !this.c.hub.isOnline(node.id)) return undefined
    this.set(key, { state: 'pending', at: now })
    void this.c.hub.instruct(node.id, { op: 'artifact.preview', artifactId }).then((result) => {
      const parsed = result.ok ? ArtifactPreview.safeParse(result.data) : undefined
      this.set(
        key,
        parsed?.success
          ? { state: 'ready', preview: parsed.data }
          : { state: 'failed', at: this.c.store.now() },
      )
    })
    return undefined
  }

  private set(key: string, entry: Entry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
    if (this.entries.size > MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value as string)
    }
  }
}
