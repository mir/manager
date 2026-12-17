import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Command } from './cli.ts'
import { ToolError } from './core.ts'
import { CONFIG_DIR, config } from './settings.ts'

/** Default export of a plugin module. */
export type Plugin = {
  /** Commands by overview heading. */
  commands: Record<string, Command[]>
  /** Commands that `mgr status` runs without arguments, by section heading. */
  status?: Record<string, string>
}

export const plugins: Plugin[] = []
export const pluginProblems: ToolError[] = []
for (const path of config.plugins ?? []) {
  try {
    const { default: plugin } = await import(pathToFileURL(resolve(CONFIG_DIR, path)).href)
    if (!plugin?.commands) throw new TypeError()
    plugins.push(plugin)
  } catch (error) {
    pluginProblems.push(new ToolError(`Plugin ${path} could not be loaded (${error instanceof Error ? error.name : 'unknown error'})`,
      'Check the path in config.ts and that the module has a default export with commands.', 'PLUGIN', 'mgr'))
  }
}
