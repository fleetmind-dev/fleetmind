// Checks that a pull request author accepted the CLA (CLA.md). Run by .github/workflows/cla.yml.

// The ticked box in the pull request template, e.g. "- [x] I have read and agree to the CLA".
const TICKED = /^\s*[-*]\s*\[[xX]\]\s*I have read and agree to the (?:\[)?CLA\b/m

// Members of the organisation that holds the copyright, and the dependency bot, need no CLA.
const EXEMPT_ASSOCIATIONS = new Set(['OWNER', 'MEMBER'])
const EXEMPT_LOGINS = new Set(['dependabot[bot]'])

export function claStatus({ body = '', association = '', login = '' }) {
  if (EXEMPT_ASSOCIATIONS.has(association) || EXEMPT_LOGINS.has(login)) {
    return { ok: true, reason: 'exempt' }
  }
  if (TICKED.test(body)) return { ok: true, reason: 'accepted' }
  return { ok: false, reason: 'missing' }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { ok, reason } = claStatus({
    body: process.env.PR_BODY ?? '',
    association: process.env.PR_AUTHOR_ASSOCIATION ?? '',
    login: process.env.PR_AUTHOR ?? '',
  })
  if (ok) {
    console.log(`CLA check passed (${reason}).`)
  } else {
    console.error(
      'Please read CLA.md and tick "I have read and agree to the CLA" in the pull request description.',
    )
    process.exit(1)
  }
}
