import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Config, Evidence, ModelInput, Report, SdkEvent } from './types.js';
import { createWorkspace } from './workspace.js';
import { executeToolCall, getChangedFiles, installAppDeps, runChecksDirect, verifyApp, cleanEnv } from './toolops.js';
import { ingestEvents, incidentKeyForEvent } from './ingest.js';
import { runStage } from './agent.js';
import { assertGithubTargetAllowed, publishIssue, publishPullRequest, waitForCi, type GithubConfig } from './github.js';
import { ensureDir, exists, sha256, stableJson } from './util.js';

type AnyObj = Record<string, any>;

function modeOf(model: ModelInput) { return model?.provider === 'scripted' ? 'mock' : 'live'; }

function hashObj(v: unknown) { return sha256(stableJson(v)); }

function quoteArg(arg: string): string {
  if (!/[ \t"'`$&|<>()^%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

async function runCmd(cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number }) {
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const useShell = process.platform === 'win32';
    const child = spawn(cmd, useShell ? args.map(quoteArg) : args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], shell: useShell });
    let stdout = ''; let stderr = '';
    const timer = opts.timeoutMs ? setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, opts.timeoutMs) : null;
    child.stdout.on('data', (d) => { stdout += String(d); if (stdout.length > 40000) stdout = stdout.slice(-40000); });
    child.stderr.on('data', (d) => { stderr += String(d); if (stderr.length > 40000) stderr = stderr.slice(-40000); });
    child.on('error', (err) => { if (timer) clearTimeout(timer); resolve({ code: null, stdout, stderr: stderr + '\n' + String(err) }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function git(args: string[], cwd: string) {
  const r = await runCmd('git', args, { cwd, env: cleanEnv(), timeoutMs: 120000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `git ${args.join(' ')} failed`);
  return r.stdout.trim();
}

async function loadState(statePath: string) {
  if (!await exists(statePath)) return null;
  return JSON.parse(await fs.readFile(statePath, 'utf8'));
}
async function saveState(statePath: string, state: any) {
  await ensureDir(path.dirname(statePath));
  const tmp = `${statePath}.tmp-${randomUUID().slice(0, 8)}`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(tmp, statePath);
}

function identityOf(input: AnyObj) {
  return {
    repository: input.repository?.url || null,
    ref: input.repository?.ref || null,
    incidentKey: input.incidentKey || incidentKeyForEvent(input.event),
    release: input.event?.release || null,
  };
}

function ensureStateMatch(prev: any, identity: any) {
  if (!prev) return null;
  const keys = ['repository', 'ref', 'incidentKey', 'release'];
  for (const k of keys) {
    if (prev.identity?.[k] !== identity[k]) return 'STATE_INPUT_MISMATCH';
  }
  return null;
}

function detectRoute(event: SdkEvent) {
  return String((event as any)?.tags?.route || '');
}

async function evaluateRegression(root: string, baseSha: string, changedFiles: Record<string, string>) {
  const testFiles = Object.keys(changedFiles).filter((p) => p.startsWith('tests/') && /\.(test|spec)\.[tj]sx?$/.test(p));
  if (testFiles.length === 0) {
    return { failedOnBase: false, failedTests: 0, runtimeErrors: 0, output: 'NO_CHANGED_TEST_FILES', testFiles: [] };
  }
  // stash/restore by copying
  const backup = new Map<string, string | null>();
  // backup current src/public and tests that will be overwritten by base
  async function backupPath(rel: string) {
    const full = path.join(root, rel);
    if (await exists(full)) backup.set(rel, await fs.readFile(full, 'utf8'));
    else backup.set(rel, null);
  }
  // collect src/public files from base and tests changed
  const srcPub = (await runCmd('git', ['ls-tree', '-r', '--name-only', baseSha, '--', 'src', 'public'], { cwd: root, env: cleanEnv(), timeoutMs: 60000 })).stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  for (const f of [...srcPub, ...testFiles]) await backupPath(f);
  // also backup any src/public files present now but not in base
  const currentSrcPub = (await runCmd('git', ['ls-files', '--', 'src', 'public'], { cwd: root, env: cleanEnv(), timeoutMs: 60000 })).stdout.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
  for (const f of currentSrcPub) await backupPath(f);

  try {
    // restore base src/public
    // remove tracked src/public then checkout from base
    await runCmd('git', ['checkout', baseSha, '--', 'src', 'public'], { cwd: root, env: cleanEnv(), timeoutMs: 60000 });
    // keep candidate tests (they are on disk). ensure they exist
    for (const tf of testFiles) {
      const full = path.join(root, tf);
      if (!(await exists(full))) {
        // try restore from changedFiles
        await ensureDir(path.dirname(full));
        await fs.writeFile(full, changedFiles[tf], 'utf8');
      }
    }
    const reportPath = path.join(root, '.tmp', `vitest-${randomUUID().slice(0,8)}.json`);
    await ensureDir(path.dirname(reportPath));
    const env = cleanEnv();
    const r = await runCmd('pnpm', ['exec', 'vitest', 'run', ...testFiles, '--reporter=json', `--outputFile=${reportPath}`], { cwd: root, env, timeoutMs: 180000 });
    let report: any = null;
    try { report = JSON.parse(await fs.readFile(reportPath, 'utf8')); } catch { report = null; }
    const assertionResults = (report?.testResults || []).flatMap((t: any) => t.assertionResults || []);
    const failedTests = assertionResults.filter((a: any) => a.status === 'failed').length;
    const runtimeErrors = Number(report?.numRuntimeErrorTestSuites || 0);
    const messages = JSON.stringify(report?.testResults || []).slice(0, 20000);
    const importPatterns = ['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','Cannot find module','Failed to resolve import','does not provide an export','Transform failed'];
    const hasImportError = importPatterns.some((p) => messages.includes(p));
    const output = ((r.stdout || '') + '\n' + (r.stderr || '')).trim().slice(-12000);
    const failedOnBase = r.code !== 0 && failedTests > 0 && runtimeErrors === 0 && !hasImportError;
    return { failedOnBase, failedTests, runtimeErrors, output: output || messages.slice(0, 4000), testFiles };
  } finally {
    // restore backups
    for (const [rel, content] of backup.entries()) {
      const full = path.join(root, rel);
      if (content === null) { await fs.rm(full, { force: true }); }
      else { await ensureDir(path.dirname(full)); await fs.writeFile(full, content, 'utf8'); }
    }
  }
}

export async function runWorkflow(input: AnyObj) {
  const started = Date.now();
  const model: ModelInput = input.model || { provider: 'openai' };
  const config: Config = input.config || {};
  const github: GithubConfig | undefined = input.github;
  const dryRun = !!input.dryRun;
  const phase = input.phase || 'repair';
  const event: SdkEvent = input.event;
  const incidentKey = incidentKeyForEvent(event);
  const identity = identityOf({ ...input, incidentKey });
  const configHash = hashObj(config);
  const inputHash = hashObj({ repository: input.repository, event: input.event, phase, dryRun, github: github ? { repository: github.repository, base: github.base, apiBase: github.apiBase } : undefined });

  const statePath = input.statePath ? path.resolve(String(input.statePath)) : null;
  let state: any = null;
  if (statePath) {
    state = await loadState(statePath);
    const mismatch = ensureStateMatch(state, identity);
    if (mismatch) return { error: mismatch, stop: mismatch };
  }

  const ws = await createWorkspace(input.repository, event);
  if ('error' in ws) {
    const stop = ws.error === 'SOURCE_REF_MISMATCH' ? 'SOURCE_REF_MISMATCH' : ws.error;
    return { stop, error: ws.error, detail: (ws as any).detail, mode: modeOf(model), model, incidentKey, configHash, inputHash };
  }

  try {
    const baseSha = ws.baseSha;
    const route = detectRoute(event);
    const allowedRoutes = ['/api/search', '/api/cart', '/api/orders'];
    if (phase !== 'ci' && !allowedRoutes.includes(route)) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'UNSUPPORTED_ROUTE', configHash, inputHash, durationMs: Date.now() - started };
    }

    // prepare deps
    const install = await installAppDeps(ws.root);
    if (!install.ok) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: install.error, detail: install.detail, configHash, inputHash, durationMs: Date.now() - started };
    }

    // CI phase
    if (phase === 'ci') {
      if (!statePath || !state?.publication?.commitSha) {
        return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'STATE_PR_REQUIRED', configHash, inputHash, durationMs: Date.now() - started };
      }
      if (!github) return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'GITHUB_TARGET_DENIED', error: 'GITHUB_TARGET_DENIED' };
      try { assertGithubTargetAllowed(github.repository); } catch { return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'GITHUB_TARGET_DENIED', error: 'GITHUB_TARGET_DENIED' }; }
      const ci = await waitForCi({ github, commitSha: state.publication.commitSha, timeoutMs: github.ciTimeoutMs ?? config.timeoutMs });
      const stop = ci.ciStatus === 'success' ? 'PR_OPENED' : ci.ciStatus === 'failure' ? 'CI_FAILED' : 'CI_PENDING';
      state = { ...state, stage: 'ci', publication: { ...state.publication, ciStatus: ci.ciStatus, ciUrl: ci.ciUrl } };
      if (statePath) await saveState(statePath, { identity, ...state, updatedAt: new Date().toISOString() });
      return { mode: modeOf(model), model, incidentKey, baseSha, stop, publication: state.publication, configHash, inputHash, durationMs: Date.now() - started };
    }

    // baseline
    const baselineChecks = await runChecksDirect(ws.root);
    const baseline = await verifyApp(ws.root, event, `baseline-${incidentKey.slice(0, 8)}`);
    if (!baselineChecks.passed) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'BASE_CHECKS_FAILED', baseline, baselineChecks, configHash, inputHash, durationMs: Date.now() - started };
    }

    // investigate
    const scriptedCursor = { i: 0 };
    const investigation = await runStage({ stage: 'investigate', root: ws.root, event, incidentKey, model, config, scriptedCursor });
    let publication: any = undefined;
    let stop = investigation.stop;
    let issueResult: any = undefined;

    if (investigation.report && github && !dryRun) {
      try {
        issueResult = await publishIssue(investigation.report, investigation.evidence, incidentKey, github);
        if (issueResult?.error) {
          // keep going to return investigation
        } else {
          publication = { ...(publication || {}), issueUrl: issueResult.issueUrl, issueNumber: issueResult.issueNumber };
        }
      } catch (e: any) {
        issueResult = { error: String(e?.message || e) };
      }
    } else if (investigation.report && github && dryRun) {
      // do not publish in dry run
    }

    if (phase === 'investigate') {
      const finalStop = investigation.report ? (publication?.issueNumber ? 'ISSUE_OPENED' : 'INVESTIGATED') : investigation.stop;
      if (statePath) await saveState(statePath, { identity, stage: 'investigate', baseSha, publication, updatedAt: new Date().toISOString() });
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: finalStop, investigation, publication, configHash, inputHash, toolsHash: investigation.toolsHash, durationMs: Date.now() - started };
    }

    if (!investigation.report) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: investigation.stop, investigation, publication, configHash, inputHash, toolsHash: investigation.toolsHash, durationMs: Date.now() - started };
    }
    if ((investigation.report as any).decision === 'needs_context') {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'NEEDS_CONTEXT', investigation, publication, configHash, inputHash, toolsHash: investigation.toolsHash, durationMs: Date.now() - started };
    }

    // repair stage - model uses tools on the same workspace (it can write)
    const repair = await runStage({ stage: 'repair', root: ws.root, event, incidentKey, model, config, knownEvidence: investigation.evidence, scriptedCursor });
    const changedFiles = await getChangedFiles(ws.root, baseSha);
    if (Object.keys(changedFiles).length === 0) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'NO_CHANGE', investigation, repair, baseline, baselineChecks, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
    }
    const hasTest = Object.keys(changedFiles).some((p) => p.startsWith('tests/'));
    if (!hasTest) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'REGRESSION_TEST_REQUIRED', investigation, repair, baseline, baselineChecks, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
    }

    // regression: changed test must fail on base
    const regression = await evaluateRegression(ws.root, baseSha, changedFiles);
    if (!regression.failedOnBase) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'REGRESSION_NOT_REPRODUCED', investigation, repair, baseline, baselineChecks, regression, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
    }

    // checks on candidate
    const checks = await runChecksDirect(ws.root);
    if (!checks.passed) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'CHECKS_FAILED', investigation, repair, baseline, baselineChecks, regression, checks, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
    }

    // verify candidate
    const verification = await verifyApp(ws.root, event, `verify-${incidentKey.slice(0,8)}`);
    if (!verification.passed) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'VERIFICATION_FAILED', investigation, repair, baseline, baselineChecks, regression, checks, verification, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
    }

    // local commit
    await git(['add', '-A', '--', 'src', 'public', 'tests'], ws.root);
    const commitMessage = `fix: ${String(repair.report?.title || incidentKey).replace(/["`$\r\n]/g, '').slice(0, 120)}`;
    const commitResult = await git(['commit', '-m', commitMessage, '--allow-empty'], ws.root).catch((e: Error) => ({ commitError: String(e?.message || e) }));
    if (commitResult && typeof commitResult === 'object' && 'commitError' in commitResult) {
      return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'COMMIT_FAILED', detail: String((commitResult as any).commitError).slice(0, 500), investigation, repair, baseline, baselineChecks, regression, checks, verification, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
    }
    const localCommitSha = await git(['rev-parse', 'HEAD'], ws.root);

    let finalStop = 'VERIFIED_LOCAL';
    let prPublication: any = publication;
    if (dryRun) {
      finalStop = 'DRY_RUN';
    } else if (github) {
      try {
        assertGithubTargetAllowed(github.repository);
        if (!publication?.issueNumber) {
          const issue = await publishIssue((repair.report || investigation.report) as Report, [...investigation.evidence, ...repair.evidence], incidentKey, github);
          if ((issue as any).error) return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'GITHUB_TARGET_DENIED', error: (issue as any).error, investigation, repair, baseline, baselineChecks, regression, checks, verification, changedFiles, publication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
          prPublication = { ...(prPublication || {}), ...issue };
        }
        const pr = await publishPullRequest({ github, issueNumber: prPublication.issueNumber, baseSha, localCommitSha, changedFiles, incidentKey, report: (repair.report || investigation.report) as Report, verification });
        prPublication = { ...prPublication, ...pr };
        const ci = await waitForCi({ github, commitSha: pr.commitSha, timeoutMs: github.ciTimeoutMs ?? 300000 });
        prPublication = { ...prPublication, ...ci };
        finalStop = ci.ciStatus === 'success' ? 'PR_OPENED' : ci.ciStatus === 'failure' ? 'CI_FAILED' : 'CI_PENDING';
      } catch (e: any) {
        const msg = String(e?.message || e);
        if (msg.includes('GITHUB_TARGET_DENIED')) {
          return { mode: modeOf(model), model, incidentKey, baseSha, stop: 'GITHUB_TARGET_DENIED', error: 'GITHUB_TARGET_DENIED', investigation, repair, baseline, baselineChecks, regression, checks, verification, changedFiles, publication: prPublication, configHash, inputHash, toolsHash: repair.toolsHash, durationMs: Date.now() - started };
        }
        throw e;
      }
    }

    if (statePath) await saveState(statePath, { identity, stage: phase, baseSha, publication: prPublication, localCommitSha, updatedAt: new Date().toISOString() });
    return {
      mode: modeOf(model), model, incidentKey, baseSha, localCommitSha,
      stop: finalStop,
      investigation, repair,
      baseline, baselineChecks, regression, checks, verification,
      changedFiles,
      patch: Object.keys(changedFiles).join('\n'),
      treeSha: prPublication?.treeSha,
      commitSha: prPublication?.commitSha || localCommitSha,
      publication: prPublication,
      durationMs: Date.now() - started,
      configHash, inputHash,
      toolsHash: repair.toolsHash || investigation.toolsHash,
    };
  } finally {
    await ws.cleanup();
  }
}
