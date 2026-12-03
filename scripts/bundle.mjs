// Bundles an app into one ESM file: `node scripts/bundle.mjs node|conductor|all`.
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const packages = ['core', 'protocol', 'adapter-sdk', 'adapter-claude-code']
const alias = Object.fromEntries(
  packages.map((name) => [`@fleetmind/${name}`, `${root}packages/${name}/src/index.ts`]),
)

const targets = {
  node: { entry: 'apps/node/src/cli.ts', out: 'apps/node/dist/fleetmind-node.mjs', external: [] },
  conductor: {
    entry: 'apps/conductor/src/cli.ts',
    out: 'apps/conductor/dist/fleetmind.mjs',
    // Native module: stays in node_modules next to the bundle.
    external: ['better-sqlite3'],
  },
}

export async function bundle(name) {
  const target = targets[name]
  if (!target) throw new Error(`unknown bundle target: ${name}`)
  await build({
    entryPoints: [root + target.entry],
    outfile: root + target.out,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // Some dependencies recognise objects by class name (an abort signal, for one); a
    // bundler that renames classes breaks them.
    keepNames: true,
    alias,
    // ws loads these optional native helpers in a try/catch.
    external: ['bufferutil', 'utf-8-validate', ...target.external],
    // Bundled CommonJS dependencies still call require().
    banner: {
      js: [
        "import { createRequire as __fmRequire } from 'node:module';",
        'const require = __fmRequire(import.meta.url);',
        // grammy's node-fetch loads the built-in punycode; outside node_modules Node then warns
        // on every start of the bundle, about code the operator cannot change.
        'const __fmEmitWarning = process.emitWarning;',
        "process.emitWarning = function (warning, ...rest) { if (rest[0] === 'DEP0040' || rest[1] === 'DEP0040' || rest[0]?.code === 'DEP0040') return; return __fmEmitWarning.call(process, warning, ...rest) };",
      ].join('\n'),
    },
    logLevel: 'warning',
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const wanted = process.argv[2] ?? 'all'
  for (const name of wanted === 'all' ? Object.keys(targets) : [wanted]) await bundle(name)
}
