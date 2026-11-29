import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCorpus, selectTasks } from '../bench/lib/corpus.mjs';
import { ARMS, DEFAULT_ARMS, ROUTING_ARMS, buildSchedule } from '../bench/lib/plan.mjs';
import { readRecords, runBenchmark } from '../bench/lib/execute.mjs';
import { FAKE_VERSION } from '../bench/fake/model.mjs';
import { resolveSettings } from '../bench/lib/cli.mjs';
import { chooseModel, MODELS, recommend } from '../src/policy.mjs';
import { repositoryFacts } from '../src/repository.mjs';
import { aggregate } from '../bench/lib/report.mjs';

// Offline only: every provider turn below goes to the fake CLIs in bench/fake.
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const corpus = await loadCorpus();

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'effort-bench-run-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

// Hide every executable on PATH, so a real codex, claude or agy could not start even if the guards failed.
function withoutPath(directory) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^path$/i.test(key) && key !== 'NODE_TEST_CONTEXT'));
  return { ...env, PATH: join(directory, 'empty-bin') };
}

// A stand-in for the Claude CLI in live mode. It never contacts a model: it answers --version and
// --help like Claude Code, then each turn reports a usage limit while limit.flag exists beside it,
// or completes without changing anything.
const CLAUDE_FLAGS = '--print --output-format --verbose --effort --resume --restricted --safe-mode --permission-mode --permission-prompts --tools --allowedTools --disallowedTools --strict-mcp-config --mcp-config --settings --setting-sources --disable-slash-commands --no-chrome --max-turns --model --append-system-prompt';
const STUB_CLAUDE = `import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

// Pin a plan with Fable so the developer's own Claude account cannot change results; subprocesses inherit it.
process.env.EFFORT_CLAUDE_PLAN = 'max';
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('2.1.299 (Claude Code)\\n'); process.exit(0); }
if (args.includes('--help')) { process.stdout.write('${CLAUDE_FLAGS}\\n'); process.exit(0); }
for await (const chunk of process.stdin) void chunk;
const flag = (name) => args[args.indexOf(name) + 1];
const session_id = randomUUID();
const emit = (event) => process.stdout.write(JSON.stringify({ session_id, ...event }) + '\\n');
emit({ type: 'system', subtype: 'init', model: 'stub-model', tools: flag('--tools').split(','), mcp_servers: [], plugins: [], permissionMode: flag('--permission-mode') });
if (existsSync(new URL('limit.flag', import.meta.url))) {
  emit({ type: 'assistant', error: 'rate_limit', message: { model: '<synthetic>', content: [{ type: 'text', text: 'You have hit your limit' }] } });
  emit({ type: 'result', subtype: 'success', is_error: true, result: 'You have hit your limit' });
  process.exit(1);
}
emit({ type: 'result', subtype: 'success', is_error: false, result: 'Left the workspace unchanged.', usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 0 }, total_cost_usd: 0.0001 });
`;

function cli(args, { env }) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [join(root, 'bench', 'run.mjs'), ...args], { cwd: root, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}

describe('offline benchmark runs', { concurrency: 1 }, () => {
  test('routing plans expand the shorthand and list each run model and effort', async (t) => {
    const directory = await scratch(t);
    const env = withoutPath(directory);
    const args = ['plan', '--arms', 'routing', '--providers', 'codex,claude,gemini', '--tasks', 'node-rename-export'];
    const result = await cli([...args, '--json'], { env });
    assert.equal(result.code, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.deepEqual(plan.arms.map((arm) => arm.name), ROUTING_ARMS);
    assert.equal(plan.schedule.length, 12);
    for (const run of plan.schedule) {
      const tier = run.arm === 'fixed-daily' ? 'daily' : run.arm === 'fixed-frontier' ? 'frontier' : 'fast';
      assert.equal(run.model, MODELS[run.provider][tier]);
      assert.equal(run.effort, run.arm === 'fixed-daily' ? 'medium' : run.arm === 'fixed-frontier' ? 'high' : 'low');
    }
    const text = await cli(args, { env });
    assert.equal(text.code, 0, text.stderr);
    for (const run of plan.schedule) assert.ok(text.stdout.includes(`${run.key}  model: ${run.model}  effort: ${run.effort}`));
    const mixed = await resolveSettings({ arms: 'routing,fixed-low,auto-route', tasks: 'node-rename-export' });
    assert.deepEqual(mixed.arms, [...ROUTING_ARMS, 'fixed-low']);
    assert.deepEqual((await resolveSettings({ tasks: 'node-rename-export' })).arms, DEFAULT_ARMS);
    for (const arm of ROUTING_ARMS) assert.ok(ARMS[arm].optional && !DEFAULT_ARMS.includes(arm));
  });

  test('routing arms refuse model pins before creating output or launching a CLI', async (t) => {
    const directory = await scratch(t);
    for (const provider of ['codex', 'claude', 'gemini']) {
      for (const arm of ROUTING_ARMS) await assert.rejects(resolveSettings({ arms: arm, tasks: 'node-paginate', [`${provider}-model`]: 'pinned' }), /Model-routing arms cannot be combined with .*model.*pin defeats the comparison/);
    }
    const out = join(directory, 'out');
    const result = await cli(['--arms', 'routing', '--claude-model', 'sonnet', '--tasks', 'node-paginate', '--out', out], { env: withoutPath(directory) });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--claude-model.*pin defeats the comparison/);
    await assert.rejects(stat(out), { code: 'ENOENT' });
    const tasks = selectTasks(corpus.tasks, { ids: 'node-paginate' });
    await assert.rejects(runBenchmark({ tasks, arms: ['auto-route'], providers: ['codex'], models: { codex: 'pinned' }, timeoutMs: 60_000 }), /pin defeats the comparison/);
  });

  test('per-arm models reach every fake CLI and results, with per-arm report statistics', async (t) => {
    const directory = await scratch(t);
    const tasks = selectTasks(corpus.tasks, { ids: 'node-rename-export,node-map-limit,node-money-refactor' });
    const facts = new Map(await Promise.all(tasks.map(async (task) => [task.id, await repositoryFacts(task.repoDir, task.prompt)])));
    const pick = (id, allowFast) => recommend({ prompt: tasks.find((task) => task.id === id).prompt, facts: facts.get(id), allowFast });
    assert.deepEqual(new Set(tasks.map((task) => pick(task.id, true).tier)), new Set(['fast', 'daily', 'frontier']));
    const result = await runBenchmark({ corpus, tasks, arms: [...ROUTING_ARMS, 'auto-route-fast'], providers: ['codex', 'claude', 'gemini'],
      seed: 'effort-bench', timeoutMs: 60_000, outDir: join(directory, 'out'), referenceArm: 'fixed-frontier' });
    const records = await readRecords(result.runsPath);
    assert.equal(records.length, 45);
    for (const record of records) {
      assert.equal(record.harnessError, null, record.key);
      assert.equal(record.providerError, null, record.key);
      const arm = ARMS[record.arm];
      const choice = pick(record.task, arm.allowFast ?? false);
      const requested = chooseModel(record.provider, arm.model === 'auto' ? choice.tier : arm.model);
      assert.equal(record.model.requested, requested, record.key);
      assert.deepEqual(record.model.observed, [requested], record.key);
      assert.equal(record.effort.initial, arm.effort === 'auto' ? choice.effort : arm.effort);
      assert.ok(record.attempts.length >= 1 && record.attempts.length <= arm.maxAttempts);
    }
    assert.ok(records.some((record) => record.arm === 'auto-route-escalate' && record.attempts.length > 1));
    // Only the arm that allows the fast tier sends the fast pick to the fast model.
    const fastModel = (record) => record.model.requested === chooseModel(record.provider, 'fast');
    assert.ok(records.some((record) => record.arm === 'auto-route-fast' && fastModel(record)));
    assert.ok(!records.some((record) => ['auto-route', 'auto-route-escalate'].includes(record.arm) && fastModel(record)));
    const summary = await readFile(result.summaryPath, 'utf8');
    assert.match(summary, /Models are selected per arm/);
    assert.match(summary, /\| Arm \| Models requested \| Models observed \|/);
    assert.match(summary, /\| `fixed-daily` \| `gpt-6.2-sol` \| `gpt-6.2-sol` \|/);
    assert.match(summary, /\| `fixed-frontier` \| `gpt-6.2-astra` \| `gpt-6.2-astra` \|/);
    assert.doesNotMatch(summary, /arms may not be comparable/);
    for (const provider of aggregate(records, result.meta).providers) {
      for (const arm of provider.arms) {
        const rows = records.filter((record) => record.provider === provider.provider && record.arm === arm.arm);
        assert.equal(arm.runs, 3);
        assert.equal(arm.passed, rows.filter((record) => record.accepted).length);
        assert.equal(arm.tokens.n, rows.filter((record) => record.usage.totalTokens !== null).length);
        assert.equal(arm.cost.n, rows.filter((record) => record.usage.costUsd !== null).length);
      }
      const chart = await readFile(join(result.outDir, `chart-${provider.provider}.svg`), 'utf8');
      assert.match(chart, /auto-route-escalate/);
      assert.match(chart, /Requested models:/);
    }
    assert.equal(result.meta.plan.modelRouting.policyVersion, records[0].effort.policyVersion);
  });

  test('a full offline run writes JSONL records, a summary and charts through the real adapters', async (t) => {
    const directory = await scratch(t);
    const workRoot = join(directory, 'work');
    await mkdir(workRoot);
    const tasks = selectTasks(corpus.tasks, { ids: 'node-map-limit' });
    const options = { arms: [...DEFAULT_ARMS], providers: ['codex', 'claude'], repeats: 1, seed: 'effort-bench' };
    const result = await runBenchmark({ corpus, tasks, ...options, timeoutMs: 60_000, outDir: join(directory, 'out'), workRoot });
    const records = await readRecords(result.runsPath);
    assert.deepEqual(records.map((record) => record.key), buildSchedule({ taskIds: ['node-map-limit'], ...options }).map((entry) => entry.key));

    for (const record of records) {
      for (const field of ['task', 'arm', 'provider', 'model', 'effort', 'attempts', 'accepted', 'acceptance', 'usage', 'wallMs', 'runStatus']) assert.ok(field in record, `${record.key} lacks ${field}`);
      assert.equal(record.mode, 'fake');
      assert.equal(record.harnessError, null);
      assert.equal(record.interrupted, false);
      assert.deepEqual(record.model.observed, [`fake-${record.provider}`]);
      assert.equal(record.accepted, record.acceptance.status === 'passed');
      assert.ok(record.attempts.length >= 1 && record.attempts.length <= 3);
      assert.ok(Number.isInteger(record.wallMs) && record.wallMs >= 0);
      const known = record.attempts.every((attempt) => attempt.usage.inputTokens !== null && attempt.usage.outputTokens !== null);
      assert.equal(record.usage.totalTokens === null, !known, record.key);
      if (known) assert.equal(record.usage.totalTokens, record.attempts.reduce((sum, attempt) => sum + attempt.usage.inputTokens + attempt.usage.outputTokens, 0));
      if (record.accepted) assert.ok(record.changedFiles.modified.includes('src/map-limit.mjs'));
    }
    for (const record of records.filter((entry) => entry.arm.startsWith('fixed-'))) {
      assert.equal(record.attempts.length, 1);
      assert.equal(record.effort.initial, record.arm.slice('fixed-'.length));
    }
    // With this seed the fake Claude fails the visible check twice, so Effort retries and
    // escalates. Claude reports no per-turn tokens on resumed turns, so the run total
    // must stay unknown rather than become a partial sum.
    const escalated = records.find((record) => record.key === 'claude/node-map-limit/auto-escalate/1');
    const ranks = escalated.attempts.map((attempt) => ['low', 'medium', 'high'].indexOf(attempt.effort));
    assert.ok(escalated.attempts.length >= 2, 'the auto-escalate run should retry');
    assert.ok(ranks.at(-1) > ranks[0], `effort should rise across attempts: ${escalated.attempts.map((attempt) => attempt.effort)}`);
    assert.ok(escalated.effort.decisions.some((decision) => decision.action === 'escalate'));
    assert.equal(escalated.usage.totalTokens, null);
    assert.equal(escalated.usage.attemptsWithTokens, 1);
    assert.equal(escalated.accepted, true);
    // Its cost is known: like Claude Code 2.1.277 and later, the fake reports the conversation's total on resume.
    assert.equal(escalated.usage.costSource, 'conversation');
    assert.equal(escalated.usage.costUsd, escalated.attempts.at(-1).usage.conversationCostUsd);
    assert.ok(escalated.usage.costUsd > escalated.attempts[0].usage.costUsd);

    const summary = await readFile(result.summaryPath, 'utf8');
    for (const expected of [/Offline fake-provider run/, /Unknown usage is not counted as zero/, /## codex/, /## claude/, /Pass rate \(95% CI\)/, /Incomplete usage/, /At a glance, against `fixed-high`/, /\| node-map-limit \| node \| hard \| medium \|/]) assert.match(summary, expected);
    for (const provider of ['codex', 'claude']) {
      const svg = await readFile(join(result.outDir, `chart-${provider}.svg`), 'utf8');
      assert.match(svg, /^<svg [^>]*role="img"/);
      assert.match(svg, /SYNTHETIC · FAKE PROVIDER/);
    }
    const meta = JSON.parse(await readFile(result.metaPath, 'utf8'));
    assert.deepEqual(meta.providerVersions, { codex: FAKE_VERSION, claude: FAKE_VERSION });
    assert.equal(meta.plannedRuns, 10);
    assert.deepEqual(await readdir(workRoot), [], 'temporary workspaces are removed');
  });

  test('an interrupted benchmark resumes without repeating finished runs', async (t) => {
    const directory = await scratch(t);
    const tasks = selectTasks(corpus.tasks, { ids: 'node-paginate' });
    const options = { corpus, tasks, arms: ['fixed-low', 'fixed-high', 'auto-rules'], providers: ['codex'], repeats: 1, seed: 'resume', timeoutMs: 60_000, outDir: join(directory, 'out'), workRoot: directory };
    const controller = new AbortController();
    const first = await runBenchmark({ ...options, signal: controller.signal, log: (line) => { if (/^\[/.test(line)) controller.abort(); } });
    assert.equal(first.interrupted, true);
    assert.equal((await readRecords(first.runsPath)).length, 1);
    assert.deepEqual(first.meta.plan.models, { codex: null, claude: null }, 'retain the model map stored before Gemini was added');
    assert.deepEqual(first.meta.models, { codex: null, claude: null });
    await assert.rejects(runBenchmark(options), /--resume/);
    await assert.rejects(runBenchmark({ ...options, resume: true, seed: 'another' }), /seed/);
    const second = await runBenchmark({ ...options, resume: true });
    assert.equal(second.skipped, 1);
    assert.equal(second.executed, 2);
    const records = await readRecords(second.runsPath);
    assert.equal(records.length, 3);
    assert.equal(new Set(records.map((record) => record.key)).size, 3);
    assert.equal(new Set(records.map((record) => record.benchId)).size, 1);
    assert.match(await readFile(second.summaryPath, 'utf8'), /\| Scored \| 3 run\(s\) \|/);
  });

  test('the CLI runs offline with nothing on PATH, plans, and rebuilds reports', async (t) => {
    const directory = await scratch(t);
    const env = withoutPath(directory);
    const out = join(directory, 'out');
    const run = await cli(['--tasks', 'node-paginate', '--arms', 'auto-escalate', '--out', out, '--work-root', directory], { env });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stderr, /No real provider is started/);
    const records = await readRecords(join(out, 'runs.jsonl'));
    assert.deepEqual(records.map((record) => record.provider).sort(), ['claude', 'codex']);
    assert.ok(records.every((record) => record.harnessError === null && record.model.observed[0]?.startsWith('fake-')));

    const meta = JSON.parse(await readFile(join(out, 'meta.json'), 'utf8'));
    assert.deepEqual(meta.plan.models, { codex: null, claude: null }, 'default plans keep the pre-Gemini shape');
    // A Gemini model option must not change a legacy plan when Gemini is not selected.
    const resumed = await cli(['--tasks', 'node-paginate', '--arms', 'auto-escalate', '--out', out, '--work-root', directory,
      '--gemini-model', 'gemini-4-argon', '--resume'], { env });
    assert.equal(resumed.code, 0, resumed.stderr);
    assert.deepEqual(await readRecords(join(out, 'runs.jsonl')), records, 'resume skips the finished pre-Gemini plan');

    await rm(join(out, 'summary.md'));
    const report = await cli(['report', out], { env });
    assert.equal(report.code, 0, report.stderr);
    assert.match(await readFile(join(out, 'summary.md'), 'utf8'), /# Effort benchmark summary/);

    const plan = await cli(['plan', '--json'], { env });
    assert.equal(plan.code, 0, plan.stderr);
    const parsed = JSON.parse(plan.stdout);
    assert.equal(parsed.mode, 'fake');
    assert.deepEqual(parsed.providers, ['codex', 'claude']);
    assert.equal(parsed.runs, corpus.tasks.length * DEFAULT_ARMS.length * 2);
    assert.ok(parsed.tasks.every((task) => ['low', 'medium', 'high'].includes(task.rulesPick)));

    const unknownArm = await cli(['--arms', 'fixed-huge'], { env });
    assert.equal(unknownArm.code, 1);
    assert.match(unknownArm.stderr, /Unknown arm: fixed-huge/);
  });

  for (const [providers, model] of [['gemini', 'gemini-4-hydrogen'], ['gemini', 'gemini-4-hydrogen-custom'], ['codex,claude,gemini', undefined]]) {
    test(`the CLI runs ${providers} offline with ${model ?? 'provider defaults'} and resumes`, async (t) => {
      const directory = await scratch(t);
      const env = withoutPath(directory);
      const out = join(directory, 'out');
      const args = ['--providers', providers, '--tasks', 'node-map-limit', '--arms', 'fixed-low,fixed-high,auto-escalate',
        '--out', out, '--work-root', directory, ...(model ? ['--gemini-model', model] : [])];
      const run = await cli(args, { env });
      assert.equal(run.code, 0, run.stderr);
      assert.match(run.stderr, /No real provider is started/);
      const records = await readRecords(join(out, 'runs.jsonl'));
      assert.deepEqual([...new Set(records.map((record) => record.provider))], providers.split(','));
      assert.equal(records.length, providers.split(',').length * 3);
      assert.ok(records.every((record) => record.harnessError === null && record.providerError === null && !record.interrupted));
      const gemini = records.filter((record) => record.provider === 'gemini');
      for (const record of gemini) {
        assert.equal(record.model.requested, model ?? null);
        assert.deepEqual(record.model.observed, model === 'gemini-4-hydrogen' ? [model] : []);
        assert.ok(record.model.observedLabels.length > 0);
        assert.ok(record.model.observedLabels.every((label) => /^Gemini 4 .+ \((Low|Medium|High)\)$/.test(label)));
        assert.equal(record.usage.costUsd, null);
        assert.ok(record.attempts.every((attempt) => attempt.usage.costUsd === null));
        assert.ok(record.attempts[0].usage.inputTokens > 0 && record.attempts[0].usage.outputTokens > 0);
        assert.equal(record.usage.totalTokens === null, record.attempts.length > 1, 'resumed tokens stay unknown');
        assert.equal(record.accepted, record.acceptance.status === 'passed');
      }
      const meta = JSON.parse(await readFile(join(out, 'meta.json'), 'utf8'));
      assert.deepEqual(meta.providerVersions, Object.fromEntries(providers.split(',').map((provider) => [provider, FAKE_VERSION])));
      assert.deepEqual(meta.plan.models, { codex: null, claude: null, gemini: model ?? null });
      assert.deepEqual(meta.models, meta.plan.models);
      assert.equal(meta.plannedRuns, records.length);
      const summary = await readFile(join(out, 'summary.md'), 'utf8');
      assert.match(summary, /## gemini/);
      assert.match(summary, /Codex and Gemini report no cost/);
      for (const provider of providers.split(',')) assert.match(await readFile(join(out, `chart-${provider}.svg`), 'utf8'), /SYNTHETIC · FAKE PROVIDER/);

      const resumed = await cli([...args, '--resume'], { env });
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.deepEqual(await readRecords(join(out, 'runs.jsonl')), records);
      const changed = await cli([...args, '--gemini-model', 'gemini-4-argon', '--resume'], { env });
      assert.equal(changed.code, 1);
      assert.match(changed.stderr, /models differ from the original run/);
    });
  }

  test('Gemini options are documented and validate before launching a provider', async (t) => {
    const directory = await scratch(t);
    const env = withoutPath(directory);
    const help = await cli(['--help'], { env });
    assert.equal(help.code, 0, help.stderr);
    for (const text of [/codex, claude, gemini/, /default: codex,claude/, /--gemini-model ID/, /--gemini-bin PATH/, /EFFORT_GEMINI_BIN, else agy/]) assert.match(help.stdout, text);
    const bin = await cli(['--providers', 'gemini', '--gemini-bin', join(directory, 'never-run-agy')], { env });
    assert.equal(bin.code, 1);
    assert.match(bin.stderr, /--gemini-bin only applies with --live/);
    const unknown = await cli(['--providers', 'unknown'], { env });
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /Choose from codex, claude, gemini/);
  });

  test('the CLI refuses live runs without an explicit, sufficient run cap', async (t) => {
    const directory = await scratch(t);
    const env = withoutPath(directory);
    const out = join(directory, 'live-out');
    const uncapped = await cli(['--live', '--out', out], { env });
    assert.equal(uncapped.code, 2);
    assert.match(uncapped.stderr, /--live needs --max-runs/);
    const undercapped = await cli(['--live', '--max-runs', '3', '--out', out], { env });
    assert.equal(undercapped.code, 2);
    assert.match(undercapped.stderr, /more than --max-runs 3/);
    // A sufficient cap gets past the guard, then stops at the CLI probe. The
    // executable deliberately does not exist, so no real provider can start.
    const missing = await cli(['--live', '--max-runs', '1', '--tasks', 'node-paginate', '--arms', 'fixed-low', '--providers', 'codex',
      '--codex-bin', join(directory, 'no-such-codex'), '--out', out], { env });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /codex CLI .* did not answer --version/);
    await assert.rejects(stat(join(out, 'runs.jsonl')), { code: 'ENOENT' });
  });

  test('live runs use the CLI that EFFORT_CLAUDE_BIN names, stop at a provider failure, and redo it on --resume', async (t) => {
    const directory = await scratch(t);
    const stub = join(directory, 'claude-stub.mjs');
    await writeFile(stub, STUB_CLAUDE);
    await writeFile(join(directory, 'limit.flag'), '');
    // Nothing is on PATH, so the stub is the only CLI that can start, and only through EFFORT_CLAUDE_BIN.
    const env = { ...withoutPath(directory), EFFORT_CLAUDE_BIN: stub };
    const out = join(directory, 'out');
    const args = ['--live', '--max-runs', '2', '--providers', 'claude', '--tasks', 'node-paginate', '--arms', 'fixed-low,fixed-high', '--out', out, '--work-root', directory];
    const limited = await cli(args, { env });
    assert.equal(limited.code, 3, limited.stderr);
    assert.match(limited.stderr, /Stopped: claude reported rate_limited in claude\/node-paginate\/fixed-(low|high)\/1\..*--resume/s);
    const meta = JSON.parse(await readFile(join(out, 'meta.json'), 'utf8'));
    assert.deepEqual(meta.providerVersions, { claude: '2.1.299 (Claude Code)' }, 'the probe asked the CLI the adapter starts');
    assert.ok(meta.harness.notes.some((note) => /conversation total/.test(note)));
    let records = await readRecords(join(out, 'runs.jsonl'));
    assert.equal(records.length, 1, 'the benchmark stops instead of starting the next run');
    assert.deepEqual([records[0].providerError, records[0].runStatus, records[0].diagnostics], ['rate_limited', 'blocked', ['claude:rate_limited']]);
    assert.match(await readFile(join(out, 'summary.md'), 'utf8'), /\| Scored \| 0 run\(s\); 1 excluded .*provider failure: rate_limited \(redone on --resume\)/s);

    // Once the limit resets, --resume redoes the excluded run and finishes the plan.
    await rm(join(directory, 'limit.flag'));
    const resumed = await cli([...args, '--resume'], { env });
    assert.equal(resumed.code, 0, resumed.stderr);
    records = await readRecords(join(out, 'runs.jsonl'));
    assert.equal(records.length, 3);
    assert.deepEqual(records.slice(1).map((record) => record.key).sort(), ['claude/node-paginate/fixed-high/1', 'claude/node-paginate/fixed-low/1']);
    // The stub changes nothing, so both runs are scored as ordinary failures.
    assert.ok(records.slice(1).every((record) => record.providerError === null && record.runStatus === 'failed' && record.accepted === false));
    assert.match(await readFile(join(out, 'summary.md'), 'utf8'), /\| Scored \| 2 run\(s\) \|/);
  });
});
