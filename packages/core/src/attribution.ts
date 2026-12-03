import { sha256Hex } from './crypto.js'

/**
 * The content rules of the outbound-write gate (PLAN 5.17): patterns that say an AI tool wrote,
 * generated or assisted something. They look for attribution phrasing and markers, not for
 * subject matter: a text may name any model or tool as long as it does not credit the work to
 * it. Pattern-based, so wording with no rule here passes; add rules, with a line in the corpus
 * test, as such wording turns up.
 */

/** What is being checked: prose, a commit message, or a field that names who wrote something. */
export type AttributionKind = 'text' | 'commit' | 'identity'

export interface AttributionFinding {
  /** Id of the rule that matched. */
  rule: string
  /** The exact text that matched, so the writer can remove it. */
  match: string
}

// Tools, models and vendors. They only count inside the phrasings below, never on their own.
const TOOLS = [
  'claude(?:[ -]code)?',
  'anthropic',
  'openai',
  'chatgpt',
  'gpt-?\\d[\\w.-]*',
  '(?:github )?copilot',
  'codex',
  'gemini',
  'cursor',
  'aider',
  'devin',
  'windsurf',
  'codeium',
  'tabnine',
  'codewhisperer',
  'amazon q',
  'cody',
  'deepseek',
  'grok',
  'llama',
  'mistral',
].join('|')
/** Tool names that are ordinary words too: in prose they count only when capitalised. */
const ORDINARY = /^(?:codex|gemini|cursor|windsurf|cody|grok|llama|mistral)$/
const AI =
  'a\\.?i\\.?|artificial intelligence|llms?|(?:large )?language models?|generative ai|genai|' +
  '(?:ai|llm)[ -](?:assistant|agent|tool|model)s?|(?:coding|code)[ -](?:assistant|agent)s?|chatbots?'
const MADE = 'generated|created|written|authored|drafted|produced|composed|made|built|coded'
// Markdown or HTML that may sit between a phrase and the tool it credits: "**Tool**", "<a …>Tool".
const MARKUP = '(?:<[^>\\n]{0,300}>|[*_`\\[])*'

interface Rule {
  id: string
  kinds: AttributionKind[]
  /** A group named `term`, when present, is the tool or word the phrase credits. */
  pattern: RegExp
}

const RULES: Rule[] = [
  {
    // "Co-Authored-By: <a tool>", "Generated-by: ...": a trailer that names a tool, not a person.
    id: 'trailer',
    kinds: ['text', 'commit'],
    pattern: new RegExp(
      `^[ \\t>*-]*(?:co-authored-by|co-author|assisted-by|generated-by|authored-by|written-by|created-by)\\s*:[^\\n]*(?:\\b(?:${TOOLS}|ai|bot|agent|assistant)\\b|\\[bot\\])[^\\n]*$`,
      'gim',
    ),
  },
  {
    // The robot line some tools append: "🤖 Generated with [Tool](link)".
    id: 'generated-line',
    kinds: ['text', 'commit'],
    pattern: new RegExp(`\\u{1F916}[^\\n]*\\b(?:${MADE})\\b[^\\n]*`, 'giu'),
  },
  {
    // "generated with Claude Code", "written by an AI assistant", "built using ChatGPT".
    id: 'made-with',
    kinds: ['text', 'commit'],
    pattern: new RegExp(
      `(?<![a-z0-9])(?:${MADE})\\s+(?:entirely |partly |mostly |in part )?(?:with|by|using|via)\\s+(?:the )?(?:help of |help from |assistance of |assistance from )?(?:an? |the )?${MARKUP}(?<term>${TOOLS}|${AI})\\b[^\\n.]*`,
      'gi',
    ),
  },
  {
    // "with the help of Copilot", "with assistance from an AI".
    id: 'helped-by',
    kinds: ['text', 'commit'],
    pattern: new RegExp(
      `(?<![a-z0-9])with (?:the )?(?:help|assistance|aid|support) (?:of|from) (?:an? |the )?${MARKUP}(?<term>${TOOLS}|${AI})\\b[^\\n.]*`,
      'gi',
    ),
  },
  {
    // A label on the work itself: "AI-generated", "[LLM-assisted]", "this PR was AI-written".
    id: 'labelled',
    kinds: ['text', 'commit'],
    pattern: new RegExp(
      `(?:^|\\[|\\(|\\b(?:this|the) [\\w ]{0,40}?(?:is|was|were|are|has been) )(?<term>${TOOLS}|ai|llm)[- ](?:generated|assisted|written|authored)\\b[^\\n.]*`,
      'gim',
    ),
  },
  {
    // A link to the session or conversation the work came from.
    id: 'session-link',
    kinds: ['text', 'commit'],
    pattern:
      /https?:\/\/(?:www\.)?(?:claude\.ai\/(?:chat|share|code|public)|chatgpt\.com\/(?:c|share|g)|chat\.openai\.com\/(?:c|share)|gemini\.google\.com\/(?:app|share)|copilot\.microsoft\.com\/(?:chats|shares)|[\w.-]+\/[\w/.-]*session_)[^\s)>\]]*/gi,
  },
  {
    // The prefix some tools put on their commit messages: "aider: fix the parser".
    id: 'tool-prefix',
    kinds: ['commit'],
    pattern: /^aider: [^\n]*/gim,
  },
  {
    // The voice of a model speaking about itself.
    id: 'ai-voice',
    kinds: ['text', 'commit'],
    pattern: /\b(?:as an ai\b[^\n.]*|i(?:'m| am) an ai\b[^\n.]*)/gi,
  },
  {
    // An author, committer or sender that is a tool, a bot or an app, not a person. A tool's
    // name counts only as the whole display name ("Devin Smith" is a person) or as the "(tool)"
    // suffix some tools add to the operator's name.
    id: 'tool-identity',
    kinds: ['identity'],
    pattern: new RegExp(
      `^(?:.*\\[bot\\].*|.*\\((?:${TOOLS})\\)\\s*(?:<[^>\\n]*>)?|(?:${TOOLS})(?: agent| bot)?\\s*(?:<[^>\\n]*>)?|.*\\b(?:bot|agent|assistant)\\b.*|.*@(?:anthropic|openai)\\.com>?|.*\\bbot@.*)$`,
      'gim',
    ),
  },
]

/** The attribution markers in `text`. A finding that contains one of `allowTerms` is dropped. */
export function findAttribution(
  text: string,
  kind: AttributionKind = 'text',
  allowTerms: string[] = [],
): AttributionFinding[] {
  // Lookalike characters (fullwidth letters, other dashes, zero-width marks) must not hide a marker.
  text = text
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
  const allowed = allowTerms.map((term) => term.toLowerCase()).filter(Boolean)
  const findings: AttributionFinding[] = []
  for (const rule of RULES) {
    if (!rule.kinds.includes(kind)) continue
    for (const found of text.matchAll(rule.pattern)) {
      const match = found[0].trim()
      const lower = match.toLowerCase()
      if (!match || allowed.some((term) => lower.includes(term))) continue
      // "built using cursor pagination" is not about the editor of that name.
      if (kind !== 'identity' && ORDINARY.test(found.groups?.term ?? '')) continue
      if (!findings.some((item) => item.match === match)) findings.push({ rule: rule.id, match })
    }
  }
  // One marker, one finding: a match inside a longer one says nothing more.
  return findings.filter(
    (item) => !findings.some((other) => other !== item && other.match.includes(item.match)),
  )
}

/** Field names that say who wrote something, in a structured payload. */
const IDENTITY_FIELD =
  /^(?:author|committer|sender|from|created_?by|generator|producer|signature)$/i

/**
 * Checks every string of a structured payload (the arguments of a tool call, the body of an
 * API request): text everywhere, and tool identities in the fields that name an author.
 */
export function scanPayload(value: unknown, allowTerms: string[] = []): AttributionFinding[] {
  const findings: AttributionFinding[] = []
  const walk = (item: unknown, key: string): void => {
    if (typeof item === 'string') {
      findings.push(...findAttribution(item, 'text', allowTerms))
      if (IDENTITY_FIELD.test(key)) findings.push(...findAttribution(item, 'identity', allowTerms))
    } else if (Array.isArray(item)) {
      for (const inner of item) walk(inner, key)
    } else if (item && typeof item === 'object') {
      for (const [name, inner] of Object.entries(item)) walk(inner, name)
    }
  }
  walk(value, '')
  return findings
}

/** A stable name for an offending text that does not repeat it (audit entries). */
export const findingHash = (finding: AttributionFinding): string =>
  sha256Hex(finding.match).slice(0, 16)
