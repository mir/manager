/**
 * Settings of mgr for your company. Copy this file and edit the copy:
 *
 *   cp config.example.ts config.ts
 *
 * Git ignores config.ts. Every section is optional. Delete the ones you don't use, and mgr explains
 * what is missing when a command needs it. Keep passwords and tokens out of this file: sign in with
 * `glab auth login`, set JIRA_TOKEN in your shell, and sign in to Slack with `mgr slack setup login`.
 *
 * Check the result with `mgr status`.
 */
import type { Config } from './scripts/settings.ts'

export default {
  // Folder that contains your project checkouts. `mgr delegate shop ...` starts an agent in ~/work/shop.
  workRoot: '~/work',

  // Used by mgr mrs, mgr mr and mgr status. Sign in with: glab auth login --hostname gitlab.example.com
  gitlab: {
    host: 'gitlab.example.com',
    projects: [
      // Use the short name in commands: mgr mr 'shop!12'.
      // production is the name under Operate > Environments that means "shipped".
      { path: 'acme/shop', production: 'production' },
      // Leave production out if the project has none.
      { path: 'acme/design-system' },
    ],
  },

  // Used by mgr jira and mgr confluence.
  // Create a token at https://id.atlassian.com/manage-profile/security/api-tokens, then set
  // JIRA_TOKEN and JIRA_EMAIL in your shell, or in one of the envFiles.
  atlassian: {
    site: 'https://example.atlassian.net',
    // The letters before the number in a ticket key, such as APP in APP-123.
    jiraProjects: ['APP', 'OPS'],
    // Relative to workRoot. Only JIRA_TOKEN, JIRA_EMAIL and ATLASSIAN_EMAIL are read from them.
    envFiles: ['shop/.env'],
  },

  // Used by mgr slack. Open Slack in a browser and copy the ID from https://app.slack.com/client/T0123ABCD/...
  // mgr reads Slack through your own signed-in browser session. Check that your company allows this.
  slack: { team: 'T0123ABCD' },

  // Links to other hosts are left out of the output. Add the internal ones you want to see.
  linkHosts: ['shop.example.com', 'acme.slack.com'],

  // Commands that only make sense at your company. Paths are relative to this file. See README.md, Plugins.
  // plugins: ['./plugins/acme/index.ts'],
} satisfies Config
