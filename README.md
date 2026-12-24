# Agent skills for engineering work

Skills for Claude Code (and other agents that read `SKILL.md`) that keep track of your engineering work: what is going
on, which agents are running, what Slack wants from you, and handing tasks to other Claude Code or Codex agents, each in
its own terminal window. This folder is also set up for one long-running manager agent: `AGENTS.md` says how it should behave.

Each skill in `.agents/skills/` works on its own. Copy only the ones you want.

| Skill | What it does | Code |
| --- | --- | --- |
| [`rex-orchestrator`](.agents/skills/rex-orchestrator/SKILL.md) | `mgr`: status of everything, delegation, Rex panes, past sessions, resume, cleanup | TypeScript |
| [`slack`](.agents/skills/slack/SKILL.md) | `slack`: Activity, mentions, DMs, search, threads, drafted replies, as you | TypeScript |
| [`slack-style`](.agents/skills/slack-style/SKILL.md) | How I like my Slack messages written. An example to replace with your own | none |
| [`gitlab`](.agents/skills/gitlab/SKILL.md) | MRs, CI and deployments with `glab` or a GitLab MCP server | none |
| [`atlassian`](.agents/skills/atlassian/SKILL.md) | Jira and Confluence with the Atlassian MCP server or `acli` | none |
| [`openmetadata`](.agents/skills/openmetadata/SKILL.md) | Data catalog lookups through the OpenMetadata MCP server | none |

```text
mgr status                                   agents, Slack and your own status commands in one read
mgr connect                                  which sign-ins work (Jira, Confluence, GitLab, Slack) and how to fix the rest
mgr delegate shop fix-table-sort brief.md    start a named agent on a task in ~/work/shop
mgr panes                                    running agents, their state and what you last told them
mgr sessions "rate limit"                    search past Claude and Codex conversations
mgr resume 1a2b3c4d                          reopen one of them
mgr confluence DOCS "rate limit"             search the pages of a Confluence space
slack activity                               everything unread in Slack's Activity tab
```

Everything reads live. There is no database, dashboard or background job.

## Requirements

- macOS and [Node.js](https://nodejs.org/) 24 or newer for the two skills with code. There is no build step, and
  `npm install` is only for development.
- `rex-orchestrator`: the [Rex](https://www.superlogical.com/rex/docs) terminal with its `rex` command, and
  [Claude Code](https://claude.com/claude-code), Codex, or both.
- `slack`: Google Chrome.

## Set up

1. Copy the skills you want into `~/.claude/skills/` for Claude Code or `~/.agents/skills/` for Codex (or clone this
   repo and work in it; `.claude/skills` links to `.agents/skills`), and link the commands:

   ```sh
   git clone https://github.com/mir/manager.git ~/work/manager
   mkdir -p ~/.local/bin   # this folder must be on PATH
   ln -s ~/work/manager/.agents/skills/rex-orchestrator/scripts/mgr ~/.local/bin/mgr
   ln -s ~/work/manager/.agents/skills/slack/scripts/slack ~/.local/bin/slack
   ```

2. Settings are optional and live outside every repo, in `~/.config/agent-skills/config.json`, with one section per
   skill. Each `SKILL.md` describes its section. For example:

   ```json
   {
     "rex-orchestrator": {
       "workRoot": "~/work",
       "status": { "My merge requests": ["glab", "mr", "list", "-g", "my-group", "--author=@me"] }
     },
     "slack": { "team": "T0123ABCD" }
   }
   ```

3. Run `mgr connect` to see which sign-ins are missing, then `mgr status`. If something is missing, they say what to do. Then start Claude Code in this folder and ask
   "how is it going?".

## Slack

`slack` has no Slack app or bot. It uses a separate Chrome profile in which you sign in, and calls Slack as you from
that tab. Some companies don't allow this, so check first. To leave Slack out of `mgr status`, leave out the `slack` section.

Reading does not mark anything as read. Posting, reacting and marking as read are separate commands, and the skill tells
the agent to get your approval for each one.

## Plugins

Commands that only make sense at your company go in a plugin of `mgr`. Git ignores
`.agents/skills/rex-orchestrator/plugins/`, so a plugin can be its own private repo. List it under
`rex-orchestrator.plugins` in the settings:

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

From the repository root:

```sh
npm install
npm run check   # TypeScript 7, oxlint and the tests
```

`cli.ts`, `core.ts` and `settings.ts` are copied into every skill with code, so each skill works alone. The tests fail
if the copies differ or if a skill imports from another. The tests use no network, so also run the command you changed.

## License

[MIT](LICENSE)
