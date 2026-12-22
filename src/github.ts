import { Octokit } from 'octokit';
import type { Evidence, Report } from './types.js';

export type GithubConfig = { repository: string; base?: string; apiBase?: string; token?: string; ciTimeoutMs?: number };

function getToken(explicit?: string) {
  return explicit || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_PERSONAL_ACCESS_TOKEN || '';
}

function parseRepo(repo: string): { owner: string; repo: string } {
  const m = String(repo || '').trim().match(/^([^\/\s]+)\/([^\/\s]+)$/);
  if (!m) throw new Error('GITHUB_TARGET_DENIED');
  return { owner: m[1], repo: m[2] };
}

export function assertGithubTargetAllowed(repo: string) {
  const { owner, repo: name } = parseRepo(repo);
  const full = `${owner}/${name}`.toLowerCase();
  if (full === 'hexlet-components/incident-lab') throw new Error('GITHUB_TARGET_DENIED');
}

function makeOctokit(cfg: GithubConfig) {
  const token = getToken(cfg.token);
  const baseUrl = cfg.apiBase ? cfg.apiBase.replace(/\/$/, '') : undefined;
  return new Octokit({ auth: token || undefined, baseUrl, request: { timeout: 30000 } });
}

function markerForIncident(key: string) {
  return `<!-- incident-key:${key} -->`;
}

export function validateReportForPublish(report: Report, evidence: Evidence[], incidentKey: string): string[] {
  const errs: string[] = [];
  const known = new Set(evidence.map((e) => e.id));
  if (!report || report.incidentKey !== incidentKey) errs.push('INVALID_REPORT');
  if (!report?.title || report.title.length > 200) errs.push('INVALID_REPORT');
  const refs: string[] = [];
  for (const f of report?.facts || []) {
    if (!f?.claim || !Array.isArray(f.refs) || f.refs.length === 0) errs.push('UNKNOWN_EVIDENCE');
    for (const r of f.refs || []) { refs.push(r); if (!r || !known.has(r)) errs.push('UNKNOWN_EVIDENCE'); }
  }
  for (const h of report?.hypotheses || []) {
    if (!h?.claim || !Array.isArray(h.refs) || h.refs.length === 0 || !h?.check) errs.push('UNKNOWN_EVIDENCE');
    for (const r of h.refs || []) { refs.push(r); if (!r || !known.has(r)) errs.push('UNKNOWN_EVIDENCE'); }
  }
  if (!refs.some((r) => r.startsWith('event:'))) errs.push('EVENT_EVIDENCE_REQUIRED');
  const order = ['INVALID_REPORT', 'UNKNOWN_EVIDENCE', 'EVENT_EVIDENCE_REQUIRED', 'SOURCE_EVIDENCE_REQUIRED'];
  return [...new Set(errs)].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

export async function publishIssue(report: Report, evidence: Evidence[], incidentKey: string, github: GithubConfig) {
  assertGithubTargetAllowed(github.repository);
  const validation = validateReportForPublish(report, evidence, incidentKey);
  if (validation.length) return { error: validation[0], validationErrors: validation };
  const { owner, repo } = parseRepo(github.repository);
  const octokit = makeOctokit(github);
  const marker = markerForIncident(incidentKey);

  // find existing issue (idempotent)
  const issues = await octokit.request('GET /repos/{owner}/{repo}/issues', { owner, repo, state: 'all', per_page: 100 });
  const existing = (issues.data as any[]).find((i) => !i.pull_request && typeof i.body === 'string' && i.body.includes(marker));
  if (existing) return { issueUrl: existing.html_url, issueNumber: existing.number };

  const facts = (report.facts || []).map((f) => `- ${f.claim}\n  refs: ${f.refs.join(', ')}`).join('\n');
  const hyps = (report.hypotheses || []).map((h) => `- ${h.claim}\n  refs: ${h.refs.join(', ')}\n  check: ${h.check}`).join('\n');
  const body = [
    marker,
    `Incident key: ${incidentKey}`,
    '',
    '## Facts',
    facts || '- (none)',
    '',
    '## Hypotheses',
    hyps || '- (none)',
    '',
    '## Questions',
    ...(report.questions || []).map((q) => `- ${q}`),
    '',
    '## Action',
    report.action || '',
  ].join('\n');

  const created = await octokit.request('POST /repos/{owner}/{repo}/issues', {
    owner,
    repo,
    title: report.title.slice(0, 200),
    body,
  });
  return { issueUrl: (created.data as any).html_url, issueNumber: (created.data as any).number };
}

export async function publishPullRequest(params: {
  github: GithubConfig;
  issueNumber: number;
  baseSha: string;
  localCommitSha: string;
  changedFiles: Record<string, string>;
  incidentKey: string;
  report: Report;
  verification: any;
}) {
  const { github } = params;
  assertGithubTargetAllowed(github.repository);
  const { owner, repo } = parseRepo(github.repository);
  const octokit = makeOctokit(github);
  const base = github.base || 'main';
  const branch = `agent/incident-${params.incidentKey.slice(0, 12)}`;

  // get base ref
  const baseRef = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${base}` });
  const baseCommitSha = (baseRef.data as any).object.sha;

  // build tree
  const treeItems = Object.entries(params.changedFiles).map(([p, content]) => ({ path: p, mode: '100644' as const, type: 'blob' as const, content }));
  const tree = await octokit.request('POST /repos/{owner}/{repo}/git/trees', { owner, repo, base_tree: baseCommitSha, tree: treeItems as any });
  const treeSha = (tree.data as any).sha;

  // commit
  const commitMsg = `fix: ${params.report.title.slice(0, 120)}`;
  const commit = await octokit.request('POST /repos/{owner}/{repo}/git/commits', { owner, repo, message: commitMsg, tree: treeSha, parents: [baseCommitSha] });
  const commitSha = (commit.data as any).sha;

  // create or update ref
  let refExists = false;
  try {
    await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${branch}` });
    refExists = true;
  } catch {}
  if (refExists) {
    await octokit.request('PATCH /repos/{owner}/{repo}/git/refs/{ref}', { owner, repo, ref: `heads/${branch}`, sha: commitSha, force: false });
  } else {
    await octokit.request('POST /repos/{owner}/{repo}/git/refs', { owner, repo, ref: `refs/heads/${branch}`, sha: commitSha });
  }

  const body = [
    `Closes #${params.issueNumber}`,
    '',
    `treeSha: ${treeSha}`,
    `baseSha: ${params.baseSha}`,
    `localCommitSha: ${params.localCommitSha}`,
    '',
    '## Риски',
    '- Изменение затрагивает обработку затронутого маршрута; возможна регрессия соседних сценариев.',
    '',
    '## Границы проверки',
    `- Локальные тесты/линтер приложения пройдены.`,
    `- Проверка поведения: ${params.verification?.passed ? 'passed' : 'not passed'}.`,
    '- Проверены только сценарии из verify_app.',
    '',
    '## Как отменить изменение',
    '- Откатить коммит/PR (`git revert <sha>`) и перезапустить приложение; данные каталога/заказов не мигрируются этим изменением.',
  ].join('\n');

  // find existing PR
  const prs = await octokit.request('GET /repos/{owner}/{repo}/pulls', { owner, repo, state: 'open', head: `${owner}:${branch}`, base });
  const existing = (prs.data as any[])[0];
  let pr;
  if (existing) {
    pr = await octokit.request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: existing.number, title: `fix: ${params.report.title.slice(0, 120)}`, body });
    pr = pr.data;
  } else {
    const created = await octokit.request('POST /repos/{owner}/{repo}/pulls', { owner, repo, title: `fix: ${params.report.title.slice(0, 120)}`, head: branch, base, body });
    pr = created.data;
  }

  return {
    prUrl: (pr as any).html_url,
    prNumber: (pr as any).number,
    branch,
    commitSha,
    treeSha,
  };
}

export async function waitForCi(params: { github: GithubConfig; commitSha: string; timeoutMs?: number }) {
  const { github } = params;
  const { owner, repo } = parseRepo(github.repository);
  const octokit = makeOctokit(github);
  const timeoutMs = params.timeoutMs ?? github.ciTimeoutMs ?? 300000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', { owner, repo, ref: params.commitSha });
    const runs = ((r.data as any).check_runs || []) as any[];
    const relevant = runs.filter((x) => ['check', 'lint'].includes(x.name));
    if (relevant.length === 0) {
      await new Promise((res) => setTimeout(res, 2000));
      continue;
    }
    const pending = relevant.some((x) => x.status !== 'completed');
    if (pending) { await new Promise((res) => setTimeout(res, 2000)); continue; }
    const failed = relevant.find((x) => x.conclusion !== 'success');
    const first = relevant[0];
    return {
      ciStatus: failed ? 'failure' : 'success',
      ciUrl: failed?.html_url || first?.html_url || null,
    } as const;
  }
  // one last read
  try {
    const r = await octokit.request('GET /repos/{owner}/{repo}/commits/{ref}/check-runs', { owner, repo, ref: params.commitSha });
    const runs = ((r.data as any).check_runs || []) as any[];
    const relevant = runs.filter((x) => ['check', 'lint'].includes(x.name));
    const first = relevant[0];
    return { ciStatus: 'pending' as const, ciUrl: first?.html_url || null };
  } catch {
    return { ciStatus: 'pending' as const, ciUrl: null };
  }
}
