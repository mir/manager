import { fileURLToPath } from 'node:url'
import { dispatch } from './cli.ts'
import { commands as agents } from './agents.ts'
import { commands as delegate } from './delegate.ts'
import { commands as status } from './status.ts'
import { commands as gitlab } from './gitlab.ts'
import { commands as jira } from './jira.ts'
import { commands as confluence } from './confluence.ts'
import { commands as slack } from './slack.ts'
import { pluginProblems, plugins } from './plugins.ts'

const groups = {
  Overview: status,
  Agents: [...agents, ...delegate],
  GitLab: gitlab,
  Jira: jira,
  Confluence: confluence,
  Slack: slack,
  ...Object.assign({}, ...plugins.map(p => p.commands)),
}

// Early Node 24 releases lack import.meta.main.
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0)
    process.exitCode = 1
  })
  for (const p of pluginProblems) process.stderr.write(`PROBLEM [${p.kind}] ${p.message}\nNext: ${p.fix}\n`)
  const output = await dispatch(groups, process.argv.slice(2))
  process.exitCode = output.exitCode
  const stream = output.stderr ? process.stderr : process.stdout
  stream.write(output.text + '\n')
}
