import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MODELS } from './policy.mjs';

// On these plans Fable runs on paid usage credits from the first token, so the
// frontier tier uses Opus instead. Artificial Analysis Intelligence Index v5
// (Nov 2026): Opus 5.5 scores 58 at xhigh and 58-59 at max, about Fable 5.2 at
// medium (56); max costs far more for at most a point.
const FABLE_EXCLUDED_PLANS = new Set(['pro', 'free']);
export const NO_FABLE_FRONTIER = Object.freeze({ model: 'opus', effort: 'xhigh' });
const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

export const fableIncluded = (plan) => !FABLE_EXCLUDED_PLANS.has(plan);

/**
 * The Claude plan: EFFORT_CLAUDE_PLAN, else the organization type Claude Code
 * caches in .claude.json (undocumented; "claude_pro" becomes "pro"). Only that
 * field is read and nothing else from the file is kept. Null when unknown.
 */
export async function claudePlan(env = {}) {
  const override = String(env.EFFORT_CLAUDE_PLAN ?? '').trim().toLowerCase();
  if (override) return override;
  try {
    const path = join(env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return null;
    const type = JSON.parse(await readFile(path, 'utf8'))?.oauthAccount?.organizationType;
    return typeof type === 'string' ? type.trim().toLowerCase().replace(/^claude_/, '') : null;
  } catch {
    return null; // Unknown plan keeps the built-in models.
  }
}

/** An automatic Claude frontier pick becomes Opus on a plan without Fable; any other model is returned as is. */
export async function planModel(provider, model, env = process.env) {
  if (provider !== 'claude' || model !== MODELS.claude.frontier) return model;
  return fableIncluded(await claudePlan(env)) ? model : NO_FABLE_FRONTIER.model;
}
