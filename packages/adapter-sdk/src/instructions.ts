export interface WriteRoute {
  /** What the worker reaches, for example an issue tracker. */
  service: string
  /** The connection to write through, or null when the operator has not connected one. */
  use: string | null
}

export interface InstructionInput {
  /** Setting `attribution.omitAi` for this worker (PLAN 5.17). */
  omitAi: boolean
  routes?: WriteRoute[]
  /** File in the working directory that holds the context pack (PLAN 5.13). */
  contextFile?: string
  /** Directory, relative to the working directory, whose files are kept as artifacts (PLAN 5.12). */
  outDir?: string
  /** Ask for a handoff note at the end of the job. */
  handoff?: boolean
  /** `chat.language` and `output.language` (PLAN 5.20). */
  chatLanguage?: string
  outputLanguage?: string
}

/** The one line on languages every worker and the master get (PLAN 5.20). */
export const languageLine = (chat = 'en', output = 'en'): string =>
  `Talk to the operator in language "${chat}". Write everything you produce (code, comments, ` +
  `commit messages, documents, pull requests, issues) in language "${output}", unless the ` +
  'operator explicitly asks for another language for that item.'

/**
 * Instructions the node puts in front of every worker, whatever the provider. They reduce how
 * often the outbound-write gate has to block; the gate, not this text, is what enforces.
 */
export function workerInstructions(input: InstructionInput): string {
  const parts: string[] = [languageLine(input.chatLanguage, input.outputLanguage)]
  if (input.contextFile) {
    parts.push(
      `Project context for this job is in ./${input.contextFile}. Read it before you start. ` +
        'More is available through the context, search and read tools.',
    )
  }
  if (input.outDir) {
    // Without this line a worker writes its results next to its sources, which end with the job.
    parts.push(
      `Put the files you make for the operator to keep (reports, exports, builds) in ` +
        `./${input.outDir}: they are kept and listed as this task's artifacts. The rest of this ` +
        'directory is deleted when the task ends.',
    )
  }
  if (input.omitAi) {
    parts.push(
      [
        'You write as the operator. Whatever you produce or publish is their work.',
        'Add no statement or marker that an AI tool wrote, generated or assisted it: no',
        'co-author trailers naming a tool, model or vendor, no "generated with" lines, no',
        'session or conversation links, no tool name as author. This applies to commits, pull',
        'requests, issues, comments, documents, e-mails and messages alike.',
      ].join(' '),
    )
    for (const route of input.routes ?? []) {
      parts.push(
        route.use
          ? `For writes to ${route.service}, use the "${route.use}" connection.`
          : `There is no route for writes to ${route.service} yet. Do the rest of the task, ` +
              'leave that write undone, and say so in your final answer.',
      )
    }
    parts.push(
      'If a write is refused, read the reason, fix the text or use the route you were given, ' +
        'and try again. Find another route to the same result instead of dropping the task.',
    )
  }
  if (input.handoff) {
    parts.push(
      'When the job ends, record a handoff with the capture tool (kind "handoff"): what is ' +
        'done, what is not tested, what waits on the operator, and the next step.',
    )
  }
  return parts.join('\n\n')
}
