import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Config } from './config.js'
import type { SecretProvider } from './secrets.js'

const TIMEOUT_MS = 120_000
const MAX_OUTPUT = 1024 * 1024

export interface Transcript {
  text: string
  /** Words the provider was unsure of, with how sure it was (0 to 1). */
  unsure: { word: string; probability: number }[]
}

export interface Speech {
  audio: Buffer
  /** `ogg` (Opus, a voice note), `wav` or `mp3`. */
  format: 'ogg' | 'wav' | 'mp3'
}

/** Words that change nothing when misheard; any other unsure word is confirmed first. */
const FILLERS = new Set(
  'a an the and or but so to of in on at for with is are was be it this that i you we uh um hmm ok okay well like just'.split(
    ' ',
  ),
)

/**
 * The unsure words that may change what the operator meant: below the threshold and not a
 * filler. Numbers and negations always count.
 */
export function meaningfulUnsure(
  words: { word: string; probability?: number }[],
  below: number,
  text = '',
): Transcript['unsure'] {
  const flips = (word: string) =>
    /\d/.test(word) || /^(no|not|never|don't|nao|não|nunca)$/i.test(word)
  // A provider that scores no word (an OpenAI-style endpoint, plain-text whisper output) is
  // never sure: the words that flip a meaning, numbers and negations, are always asked about.
  const scored = words.some((item) => typeof item.probability === 'number')
  const all: { word: string; probability?: number }[] =
    scored || words.length > 0
      ? words
      : text.split(/\s+/).map((word) => ({ word, probability: undefined }))
  return all
    .map((item) => ({
      word: item.word.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''),
      probability: item.probability ?? (scored ? 1 : 0),
    }))
    .filter(({ word, probability }) => {
      if (!word || probability >= below) return false
      if (flips(word)) return true
      return scored && word.length >= 3 && !FILLERS.has(word.toLowerCase())
    })
}

/** Runs a command with `{file}` replaced, input on stdin; resolves with its standard output. */
function runCommand(argv: string[], file: string, input?: string): Promise<string> {
  const [program, ...args] = argv.map((part) => part.replaceAll('{file}', file))
  return new Promise((resolve, reject) => {
    const child = execFile(
      program as string,
      args,
      { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env: { PATH: process.env.PATH ?? '' } },
      (error, stdout) => {
        if (error) reject(new Error(`${program} failed: ${error.message.split('\n')[0]}`))
        else resolve(stdout)
      },
    )
    child.stdin?.end(input ?? '')
  })
}

/**
 * Speech to text and back (PLAN 5.23), with the providers the settings name. Audio is written
 * to a private temporary directory only for a local command, and removed right after.
 */
export class Voice {
  constructor(
    private readonly config: Config['voice'],
    private readonly secrets: SecretProvider,
    private readonly provider: () => { stt: string; tts: string; confirmBelow?: number },
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  get canTranscribe(): boolean {
    return this.provider().stt !== 'none'
  }

  get canSpeak(): boolean {
    return this.provider().tts !== 'none'
  }

  private async withFile<T>(name: string, use: (file: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'fleetmind-voice-'))
    try {
      return await use(join(dir, name))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  private async key(): Promise<Record<string, string>> {
    const name = this.config.http.keySecret
    if (!name) return {}
    const value = await this.secrets.get(name)
    if (value === undefined) throw new Error(`the secret ${name} for the speech API is missing`)
    return { authorization: `Bearer ${value}` }
  }

  private url(path: string): string {
    if (!this.config.http.url) throw new Error('voice.http.url is not set')
    return `${this.config.http.url.replace(/\/+$/, '')}${path}`
  }

  async transcribe(audio: Buffer, format: string): Promise<Transcript> {
    const stt = this.provider().stt
    let text: string
    let words: { word: string; probability?: number }[] = []
    if (stt === 'whisper-local') {
      if (this.config.whisperCommand.length === 0)
        throw new Error('voice.whisperCommand is not set')
      const out = await this.withFile(`in.${format}`, (file) => {
        writeFileSync(file, audio, { mode: 0o600 })
        return runCommand(this.config.whisperCommand, file)
      })
      // JSON when the command prints it; plain text otherwise, even text that parses ("42").
      let parsed: unknown
      try {
        parsed = JSON.parse(out)
      } catch {}
      const json = parsed as { text?: unknown; words?: unknown } | null
      if (typeof json === 'object' && json !== null && typeof json.text === 'string') {
        text = json.text
        words = Array.isArray(json.words) ? json.words : []
      } else text = out
    } else if (stt === 'http') {
      const form = new FormData()
      form.set('file', new Blob([new Uint8Array(audio)]), `voice.${format}`)
      form.set('model', this.config.http.sttModel)
      form.set('response_format', 'verbose_json')
      form.append('timestamp_granularities[]', 'word')
      const response = await this.fetchFn(this.url('/audio/transcriptions'), {
        method: 'POST',
        headers: await this.key(),
        body: form,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`the speech API answered HTTP ${response.status}`)
      const body = (await response.json()) as { text?: string; words?: typeof words }
      text = String(body.text ?? '')
      words = Array.isArray(body.words) ? body.words : []
    } else {
      throw new Error('no speech-to-text provider is set (voice.stt)')
    }
    return {
      text: text.trim(),
      unsure: meaningfulUnsure(
        words,
        this.provider().confirmBelow ?? this.config.confirmBelow,
        text,
      ),
    }
  }

  async speak(text: string): Promise<Speech> {
    const tts = this.provider().tts
    if (tts === 'piper-local') {
      if (this.config.piperCommand.length === 0) throw new Error('voice.piperCommand is not set')
      const format = this.config.piperFormat
      const audio = await this.withFile(`out.${format}`, async (file) => {
        await runCommand(this.config.piperCommand, file, text)
        return readFileSync(file)
      })
      return { audio, format }
    }
    if (tts === 'http') {
      const response = await this.fetchFn(this.url('/audio/speech'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await this.key()) },
        body: JSON.stringify({
          model: this.config.http.ttsModel,
          voice: this.config.http.ttsVoice,
          input: text,
          response_format: 'opus',
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`the speech API answered HTTP ${response.status}`)
      return { audio: Buffer.from(await response.arrayBuffer()), format: 'ogg' }
    }
    throw new Error('no text-to-speech provider is set (voice.tts)')
  }
}
