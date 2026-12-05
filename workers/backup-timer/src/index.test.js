// Spec 0091 (AC1, AC6, AC6b): the backup timer builds the right GitHub request
// for each cron and throws (no retry) on anything but 204. No real network.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect, vi, afterEach } from 'vitest'
import worker, { CRON_WORKFLOWS, dispatchForCron } from './index.js'

const TOKEN = 'test-token-not-real'
const ENV = { GITHUB_DISPATCH_TOKEN: TOKEN }
const BASE = 'https://api.github.com/repos/YellowVelo/whisker-watch-supabase/actions/workflows'

function fakeFetch(status = 204) {
  return vi.fn(async () => new Response(null, { status }))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('backup timer: request per cron', () => {
  it.each([
    ['0 8 * * *', 'db-backup.yml'],
    ['15 8 * * *', 'storage-backup.yml'],
    ['7 * * * *', 'function-health.yml'],
  ])('cron %s starts %s on main with the spec headers', async (cron, file) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const f = fakeFetch(204)
    await expect(dispatchForCron(cron, ENV, f)).resolves.toBe(file)

    expect(f).toHaveBeenCalledTimes(1)
    const [url, init] = f.mock.calls[0]
    expect(url).toBe(`${BASE}/${file}/dispatches`)
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toEqual({ ref: 'main' })
    expect(init.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'wysker-watch-backup-timer',
    })
  })

  it('maps exactly the three crons in wrangler.jsonc', () => {
    const raw = readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8')
    const crons = JSON.parse(raw.match(/"crons"\s*:\s*(\[[^\]]*\])/)[1])
    expect(crons).toEqual(['0 8 * * *', '15 8 * * *', '7 * * * *'])
    expect(Object.keys(CRON_WORKFLOWS).sort()).toEqual([...crons].sort())
    expect(raw).not.toMatch(/"routes"|"assets"/)
  })
})

describe('backup timer: failures throw once, never leak the token', () => {
  it.each([401, 404, 500])('status %i throws naming the workflow and status', async (status) => {
    const f = fakeFetch(status)
    const err = await dispatchForCron('0 8 * * *', ENV, f).catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain('db-backup.yml')
    expect(err.message).toContain(String(status))
    expect(err.message).not.toContain(TOKEN)
    expect(f).toHaveBeenCalledTimes(1) // no retry
  })

  it('a 200 (not 204) also counts as failure', async () => {
    const f = vi.fn(async () => new Response('{}', { status: 200 }))
    await expect(dispatchForCron('7 * * * *', ENV, f)).rejects.toThrow(/function-health\.yml.*200/)
    expect(f).toHaveBeenCalledTimes(1)
  })

  it('missing token throws without calling GitHub', async () => {
    const f = fakeFetch(204)
    await expect(dispatchForCron('15 8 * * *', {}, f)).rejects.toThrow(/GITHUB_DISPATCH_TOKEN/)
    await expect(dispatchForCron('15 8 * * *', { GITHUB_DISPATCH_TOKEN: '' }, f)).rejects.toThrow(
      /GITHUB_DISPATCH_TOKEN/,
    )
    expect(f).not.toHaveBeenCalled()
  })

  it('unknown cron throws without calling GitHub', async () => {
    const f = fakeFetch(204)
    await expect(dispatchForCron('0 9 * * *', ENV, f)).rejects.toThrow(/0 9 \* \* \*/)
    await expect(dispatchForCron('toString', ENV, f)).rejects.toThrow(/no workflow/)
    expect(f).not.toHaveBeenCalled()
  })
})

describe('backup timer: scheduled() handler', () => {
  it('makes exactly one fetch call per event, using global fetch', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const f = fakeFetch(204)
    vi.stubGlobal('fetch', f)
    await worker.scheduled({ cron: '0 8 * * *' }, ENV, {})
    expect(f).toHaveBeenCalledTimes(1)
    expect(f.mock.calls[0][0]).toBe(`${BASE}/db-backup.yml/dispatches`)
  })

  it('rejects (so Cloudflare logs an error) on a rejected key, with one fetch call', async () => {
    const f = fakeFetch(401)
    vi.stubGlobal('fetch', f)
    await expect(worker.scheduled({ cron: '15 8 * * *' }, ENV, {})).rejects.toThrow(
      /storage-backup\.yml.*401/,
    )
    expect(f).toHaveBeenCalledTimes(1)
  })
})
