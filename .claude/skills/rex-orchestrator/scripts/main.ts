import { fileURLToPath } from 'node:url'
import { dispatch, type Program } from './cli.ts'
import { commands as agents } from './agents.ts'
import { commands as delegate } from './delegate.ts'
import { commands as status } from './status.ts'
import { commands as confluence } from './confluence.ts'
import { commands as connect } from './connect.ts'
import { pluginProblems, plugins } from './plugins.ts'

const program: Program = {
  name: 'mgr',
  about: 'run and follow coding agents in Rex',
  footer: 'Reads live. Run mgr COMMAND --help for options and examples. Use --json for data.\n' +
    'A PROBLEM and exit 1 indicate missing or incomplete results.',
}

const groups = {
  Overview: [...status, ...connect],
  Agents: [...agents, ...delegate],
  Search: confluence,
  ...Object.assign({}, ...plugins.map(p => p.commands)),
}

// Early Node 24 releases lack import.meta.main.
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0)
    process.exitCode = 1
  })
  for (const p of pluginProblems) process.stderr.write(`PROBLEM [${p.kind}] ${p.message}\nNext: ${p.fix}\n`)
  const output = await dispatch(program, groups, process.argv.slice(2))
  process.exitCode = output.exitCode
  const stream = output.stderr ? process.stderr : process.stdout
  stream.write(output.text + '\n')
}
