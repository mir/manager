# Manager

A folder for one long-running AI agent that keeps track of your engineering work. It tells you what is going on, finds
context and hands tasks to other Claude Code or Codex agents, each in its own terminal window.

It has two parts:

- **`AGENTS.md`**: how the manager agent should behave.
- **The manager skill** with **`mgr`**, a command-line tool that the agent runs. You can run it too.

```text
mgr status                                   agents, merge requests, Slack and Jira in one read
mgr delegate shop fix-table-sort brief.md    start a named agent on a task in ~/work/shop
mgr panes                                    running agents, their state and what you last told them
mgr sessions "rate limit"                    search past Claude and Codex conversations
mgr resume 1a2b3c4d                          reopen one of them
mgr mr 'shop!12'                             one merge request with reviews, comments, CI and deployments
```

`mgr` reads everything live. It has no database, dashboard or background jobs.

## Requirements

- macOS and [Node.js](https://nodejs.org/) 24 or newer. There is no build step, and `npm install` is only for development.
- The [Rex](https://www.superlogical.com/rex/docs) terminal with its `rex` command. Agents, delegation and resume depend on it.
- [Claude Code](https://claude.com/claude-code), Codex, or both.
- Optional: [`glab`](https://gitlab.com/gitlab-org/cli) for GitLab, an Atlassian API token for Jira and Confluence, and
  Google Chrome for Slack.

## Set up

1. Clone this repo and link the command:

   ```sh
   git clone https://github.com/mir/manager.git ~/work/manager
   mkdir -p ~/.local/bin
   ln -s ~/work/manager/.claude/skills/manager/scripts/mgr ~/.local/bin/mgr   # this folder must be on PATH
   ```

2. Create your settings. The example explains every field:

   ```sh
   cd ~/work/manager/.claude/skills/manager
   cp config.example.ts config.ts
   ```

3. Sign in to what you use:
   - **GitLab:** `glab auth login --hostname YOUR_HOST`
   - **Jira and Confluence:** set `JIRA_TOKEN` and `JIRA_EMAIL` in your shell.
   - **Slack:** `mgr slack setup login`. Read the note below first.

4. Run `mgr status`. If something is missing, it says what to do.

Then start Claude Code in this folder and ask "how is it going?".

## Slack

`mgr slack` has no Slack app or bot. It uses a separate Chrome profile in which you sign in, and calls Slack as you from
that tab. Some companies don't allow this, so check first. To leave Slack out, remove `slack` from `config.ts`.

Reading does not mark anything as read. Posting, reacting and marking as read are separate commands, and the skill tells
the agent to get your approval for each one.

## Plugins

Commands that only make sense at your company go in a plugin. Git ignores `plugins/`, so a plugin can be its own private
repo. List it under `plugins` in `config.ts`:

```ts
// plugins/acme/index.ts
import type { Plugin } from '../../scripts/plugins.ts'

export default {
  commands: {
    // Heading in the overview, then its commands
    Deploys: [{
      name: 'deploys', summary: 'Latest deployments', usage: '[QUERY]', max: 1,
      help: 'Shown by mgr deploys --help.',
      run: async ({ positionals }) => ({ data: [], text: 'No deployment found.' }),
    }],
  },
  // Optional: sections of mgr status, each with the command it runs
  status: { Deploys: 'deploys' },
} satisfies Plugin
```

Add a `NOTES.md` next to it with anything the agent should know. Plugins run with your permissions, so only use ones you trust.

## Development

From `.claude/skills/manager`:

```sh
npm install
npm run check   # TypeScript 7, oxlint and the tests
```

The tests use no network, so also run the command you changed. `SKILL.md` has the rules for changing `mgr`.

## License

[MIT](LICENSE)
