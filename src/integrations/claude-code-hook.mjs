import { open, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { MODELS, recommend, enabledFlag, fastAllowed } from '../policy.mjs';

// Claude Code UserPromptSubmit suggestions, with skill-based routing by opt-in.
// Prompt and transcript text stay in memory: never written, logged or sent.
// https://code.claude.com/docs/en/hooks#userpromptsubmit
const CEILING = 'high'; // Effort's rules never suggest more than high.
const MAX_PROMPT_CHARACTERS = 100_000;
// Claude Code 2.1.325 writes attachment and request entries of 100 KB and more into
// the transcript, so a single turn can put the previous prompt hundreds of KB back.
export const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
// Only lines that can be user entries are parsed; the large entries are skipped as text.
const USER_ENTRY = /"type"\s*:\s*"user"/;
export const MAX_INPUT_BYTES = 1_048_576;
// On these plans Fable runs on paid usage credits from the first token, so the
// frontier tier uses Opus instead. Artificial Analysis Intelligence Index v5
// (Nov 2026): Opus 5.5 scores 58 at xhigh and 58-59 at max, about Fable 5.2 at
// medium (56); max costs far more for at most a point.
const FABLE_EXCLUDED_PLANS = new Set(['pro', 'free']);
export const NO_FABLE_FRONTIER = Object.freeze({ model: 'opus', effort: 'xhigh' });
const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

function eligiblePrompt(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.hook_event_name !== undefined && event.hook_event_name !== 'UserPromptSubmit') return false;
  const { prompt } = event;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARACTERS) return false;
  // Commands and skills arrive as typed (/name args) and ! lines run a shell;
  // neither describes the task the next requests will work on.
  return !/^\s*[/!]/.test(prompt);
}

const recommendPrompt = (prompt) => recommend({ prompt, provider: 'claude', maxEffort: CEILING });
const hasSignal = ({ features }) => features.critical || features.complex || features.mechanical;
const shortFollowUp = (prompt, suggested) => prompt.trim().length <= 80 && !hasSignal(suggested);

/**
 * Pure advice from the prompt, explicit environment and earlier eligible prompts
 * (newest first). No repository facts, event effort or $CLAUDE_EFFORT are used.
 */
export function promptAdvice(event, { env = {}, previousPrompts = [], plan = null } = {}) {
  if (!eligiblePrompt(event)) return null;
  const { prompt } = event;
  let suggested;
  try { suggested = recommendPrompt(prompt); } catch { return null; }
  let inherited = false;
  if (shortFollowUp(prompt, suggested)) {
    for (const earlier of previousPrompts.slice(0, 3)) {
      const candidate = recommendPrompt(earlier);
      if (!hasSignal(candidate)) continue;
      suggested = candidate;
      inherited = true;
      break;
    }
  }
  const noFable = suggested.tier === 'frontier' && FABLE_EXCLUDED_PLANS.has(plan);
  const suffix = (noFable ? " Fable isn't included in your plan." : '') + (inherited ? ' Based on your earlier request.' : '');
  // A fast pick is shown as a suggestion; it routes to the fast fork only when
  // EFFORT_ALLOW_FAST allows it as well as EFFORT_AUTO_ROUTE.
  const heldFast = suggested.effort === 'low' && !fastAllowed(env);
  if (!enabledFlag(env.EFFORT_AUTO_ROUTE) || suggested.effort === 'medium' || heldFast) {
    const { model, effort } = noFable ? NO_FABLE_FRONTIER : { model: MODELS.claude[suggested.tier], effort: suggested.effort };
    return { systemMessage: `Effort suggests ${model} · ${effort} effort for this prompt (/model ${model}, /effort ${effort}).${suffix}` };
  }
  const tier = suggested.effort === 'low' ? 'fast' : suggested.tier === 'frontier' ? 'frontier' : null;
  const skill = `effort-project:route-${tier ?? 'hard'}${noFable ? '-opus' : ''}`;
  const additionalContext = tier
    ? `Effort Project hook: Do not carry out the request yourself. Invoke the Skill tool with skill "${skill}", passing the user's request verbatim as its arguments plus any earlier conversation context the worker needs. Then relay the result to the user.`
    : `Effort Project hook: Before anything else, invoke the Skill tool with skill "${skill}", then carry out the user's request as written.`;
  const systemMessage = noFable
    ? `Effort: ${NO_FABLE_FRONTIER.model} at ${NO_FABLE_FRONTIER.effort} effort for this prompt.`
    : tier ? `Effort: ${MODELS.claude[tier]} at ${suggested.effort} effort for this prompt.`
    : 'Effort: high effort for this prompt.';
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext }, systemMessage: systemMessage + suffix };
}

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

async function previousPrompts(event) {
  if (!eligiblePrompt(event) || !shortFollowUp(event.prompt, recommendPrompt(event.prompt))) return [];
  const path = event.transcript_path;
  if (typeof path !== 'string' || !isAbsolute(path)) return [];
  let file;
  try {
    if (!(await stat(path)).isFile()) return []; // Avoid opening pipes and devices.
    file = await open(path, 'r');
    const info = await file.stat();
    if (!info.isFile()) return [];
    const offset = Math.max(0, info.size - MAX_TRANSCRIPT_BYTES);
    const buffer = Buffer.alloc(Math.min(info.size, MAX_TRANSCRIPT_BYTES));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    if (offset > 0) lines.shift(); // The tail can start in the middle of a JSON line.
    const prompts = [];
    for (let i = lines.length - 1; i >= 0 && prompts.length < 3; i--) {
      if (!USER_ENTRY.test(lines[i])) continue;
      let entry;
      try { entry = JSON.parse(lines[i]); } catch { continue; }
      if (entry?.type !== 'user' || entry.isMeta === true || entry.message?.role !== 'user') continue;
      const content = entry.message.content;
      const prompt = typeof content === 'string' ? content : Array.isArray(content)
        ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
      if (!eligiblePrompt({ prompt }) || /^\s*<command-/.test(prompt) || prompt === event.prompt) continue;
      prompts.push(prompt);
    }
    return prompts;
  } catch {
    return []; // Context is optional; never report errors that could contain text.
  } finally {
    try { await file?.close(); } catch { /* ignore */ }
  }
}

function readEvent(stream, timeoutMs) {
  if (stream.isTTY) return Promise.resolve(null); // Started by hand, not by Claude Code.
  return new Promise(done => {
    const chunks = [];
    let size = 0, timer;
    const finish = (text) => {
      clearTimeout(timer);
      stream.removeListener('data', onData).removeListener('end', onEnd).removeListener('error', onError);
      if (text === null) stream.destroy?.();
      done(text);
    };
    const onData = (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += bytes.length;
      if (size > MAX_INPUT_BYTES) return finish(null);
      chunks.push(bytes);
    };
    const onEnd = () => finish(Buffer.concat(chunks).toString('utf8'));
    const onError = () => finish(null);
    timer = setTimeout(() => finish(null), timeoutMs);
    stream.on('data', onData).on('end', onEnd).on('error', onError);
  });
}

const write = (stream, text) => new Promise((done, fail) => stream.write(text, error => (error ? fail(error) : done())));

/**
 * Read one hook event and print a suggestion (optionally routing context), or nothing.
 * Never throws, blocks, or rewrites the prompt; the caller always exits 0.
 */
export async function runPromptHook({
  stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, inputTimeoutMs = 3000, env = process.env,
} = {}) {
  try {
    const text = await readEvent(stdin, inputTimeoutMs);
    if (!text) return null;
    let event;
    try { event = JSON.parse(text); } catch { return null; }
    const advice = promptAdvice(event, { env, previousPrompts: await previousPrompts(event), plan: await claudePlan(env) });
    if (advice) await write(stdout, JSON.stringify(advice) + '\n');
    return advice;
  } catch {
    // Fixed text only: error messages can quote the hook input, which holds the prompt.
    try { stderr.write('effort-project: prompt advice skipped after an internal error.\n'); } catch { /* ignore */ }
    return null;
  }
}
