#!/usr/bin/env node
/**
 * List failed or cancelled GitHub Actions jobs/steps for the current workflow run.
 * Emits Slack mrkdwn lines with links to the job log (anchored to the step when known).
 */

const repo = process.env.GITHUB_REPOSITORY;
const runId = process.env.GITHUB_RUN_ID;
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
const includeCancelled = process.env.INCLUDE_CANCELLED !== 'false';

if (!repo || !runId || !token) {
  console.error('GITHUB_REPOSITORY, GITHUB_RUN_ID, and GH_TOKEN are required');
  process.exit(1);
}

const badConclusions = includeCancelled
  ? new Set(['failure', 'cancelled'])
  : new Set(['failure']);

/** @param {string} name */
function shouldSkipJob(name) {
  const normalized = name.trim().toLowerCase();
  return normalized === 'notify' || normalized.startsWith('notify /');
}

/** @param {string} conclusion */
function isBad(conclusion) {
  return badConclusions.has(conclusion);
}

/** @param {string} url @param {number} stepNumber */
function stepUrl(url, stepNumber) {
  return `${url}#step:${stepNumber}:1`;
}

/** @param {unknown} payload */
function jobsFromPayload(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (payload && typeof payload === 'object' && Array.isArray(payload.jobs)) {
    return payload.jobs;
  }
  return [];
}

async function fetchJobs() {
  const jobs = [];
  let page = 1;

  while (true) {
    const response = await fetch(
      `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );

    if (!response.ok) {
      throw new Error(`GitHub Actions jobs API returned ${response.status}`);
    }

    const payload = await response.json();
    jobs.push(...jobsFromPayload(payload));

    const next = parseLinkHeader(response.headers.get('link')).next;
    if (!next) {
      break;
    }
    page += 1;
  }

  return jobs;
}

/** @param {string | null} header */
function parseLinkHeader(header) {
  /** @type {{ next?: string }} */
  const links = {};
  if (!header) {
    return links;
  }

  for (const part of header.split(',')) {
    const match = part.match(/<([^>]+)>;\s*rel="([^"]+)"/);
    if (match) {
      links[match[2]] = match[1];
    }
  }

  return links;
}

/** @param {Array<{ name?: string, conclusion?: string | null, html_url?: string, steps?: Array<{ name?: string, conclusion?: string | null, number?: number }> }>} jobs */
function formatFailedJobs(jobs) {
  /** @type {string[]} */
  const lines = [];

  for (const job of jobs) {
    const jobName = job.name?.trim();
    if (!jobName || shouldSkipJob(jobName) || !isBad(job.conclusion ?? '')) {
      continue;
    }

    const jobUrl = job.html_url ?? `https://github.com/${repo}/actions/runs/${runId}`;
    const failedSteps = (job.steps ?? []).filter((step) => isBad(step.conclusion ?? ''));

    if (failedSteps.length > 0) {
      for (const step of failedSteps) {
        const stepName = step.name?.trim() || 'Unknown step';
        const url = step.number ? stepUrl(jobUrl, step.number) : jobUrl;
        lines.push(`• <${url}|${jobName} › ${stepName}> (${step.conclusion})`);
      }
      continue;
    }

    lines.push(`• <${jobUrl}|${jobName}> (${job.conclusion})`);
  }

  return lines;
}

try {
  const lines = formatFailedJobs(await fetchJobs());
  process.stdout.write(lines.join('\n'));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
}
