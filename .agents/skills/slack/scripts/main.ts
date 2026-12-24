import { fileURLToPath } from 'node:url'
import { dispatch, type Program } from './cli.ts'
import { commands } from './commands.ts'

const program: Program = {
  name: 'slack',
  about: 'read and answer Slack as yourself, through a signed-in browser profile',
  alwaysJson: true,
  footer: 'Run slack COMMAND --help for options and examples. Every result is JSON.\n' +
    'Reads preserve unread state. mine=true identifies your messages.\n' +
    'OK and EMPTY exit 0. Only EMPTY verifies no results. PARTIAL (20) means incomplete even when ok=true.\n' +
    'Check warnings. For FAILED see error.detail and error.fix. Missing output is a failure.',
}

// Early Node 24 releases lack import.meta.main.
if (import.meta.main ?? process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0)
    process.exitCode = 1
  })
  const output = await dispatch(program, { Slack: commands }, process.argv.slice(2))
  process.exitCode = output.exitCode
  process.stdout.write(output.text + '\n')
}
