/**
 * Reads the user's settings: one JSON file with a section per skill, outside every repository.
 * This file is the same in every skill. Each skill checks its own section.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const chosen = process.env.AGENT_SKILLS_CONFIG
export const CONFIG_FILE = resolve(chosen || join(homedir(), '.config/agent-skills/config.json'))
export const CONFIG_DIR = dirname(CONFIG_FILE)

let all: Record<string, unknown> = {}
let problem: string | undefined
if (chosen || existsSync(CONFIG_FILE)) {
  try {
    const value: unknown = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) all = value as Record<string, unknown>
    else problem = 'it must hold a JSON object with a section per skill'
  } catch (error) {
    // The message can quote the file, so name only the kind of failure.
    problem = `it could not be read as JSON (${error instanceof Error ? error.name : 'unknown error'})`
  }
}

/** Problem with the whole file, if any. Sections are then empty. */
export const fileProblem = problem

/** One skill's section, or undefined when the file or the section is missing. */
export function section(name: string): Record<string, unknown> | undefined {
  const value = all[name]
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Expand a leading ~ and resolve a path relative to the settings file. */
export function settingPath(path: string): string {
  return resolve(CONFIG_DIR, path.replace(/^~(?=\/|$)/, homedir()))
}
