// Spec 0091 (FR1, FR10): starts GitHub Actions workflows on Cloudflare's cron
// timer. Each cron maps to one workflow, started on `main` through GitHub's
// workflow_dispatch API. Any reply but 204 throws, so it shows as an error in
// Cloudflare's logs. Cloudflare doesn't retry scheduled events and this code
// doesn't either (AC6).

export const REPO = 'YellowVelo/whisker-watch-supabase'
export const USER_AGENT = 'wysker-watch-backup-timer'

// Keep in step with triggers.crons in wrangler.jsonc.
export const CRON_WORKFLOWS = {
  '0 8 * * *': 'db-backup.yml',
  '15 8 * * *': 'storage-backup.yml',
  '7 * * * *': 'function-health.yml',
}

export function dispatchUrl(workflowFile) {
  return `https://api.github.com/repos/${REPO}/actions/workflows/${workflowFile}/dispatches`
}

/**
 * Starts the workflow for one cron firing. Never includes the token in an error.
 * @param {string} cron
 * @param {{ GITHUB_DISPATCH_TOKEN?: string }} env
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<string>} the workflow file that was started
 */
export async function dispatchForCron(cron, env, fetchImpl = fetch) {
  const workflowFile = Object.prototype.hasOwnProperty.call(CRON_WORKFLOWS, cron)
    ? CRON_WORKFLOWS[cron]
    : undefined
  if (!workflowFile) {
    throw new Error(`backup-timer: no workflow for cron "${cron}"`)
  }
  const token = env?.GITHUB_DISPATCH_TOKEN
  if (!token) {
    throw new Error(`backup-timer: GITHUB_DISPATCH_TOKEN is not set; ${workflowFile} not started`)
  }

  const res = await fetchImpl(dispatchUrl(workflowFile), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ ref: 'main' }),
  })

  if (res.status !== 204) {
    throw new Error(`backup-timer: starting ${workflowFile} failed with status ${res.status}`)
  }
  console.log(`backup-timer: started ${workflowFile}`)
  return workflowFile
}

export default {
  async scheduled(event, env, _ctx) {
    await dispatchForCron(event.cron, env)
  },
}
