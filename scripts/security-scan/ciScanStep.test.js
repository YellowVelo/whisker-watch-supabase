// CI's security scanner step never holds or prints a hosted database address.
// Spec 0091 incident (2026-12-03): the old step scanned dev and printed the
// Supabase CLI's stderr raw, and a "failed to parse connection string" error
// carried the dev address, password included, into a public log. Since spec
// 0093 the scan runs on the throwaway backend, so CI needs no address at all.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n');
const workflows = fs.readdirSync(path.join(ROOT, '.github', 'workflows')).map((f) => `.github/workflows/${f}`);
const ci = read('.github/workflows/ci.yml');
const scan = read('scripts/ci-backend/scan.mjs');

describe('CI security scanner', () => {
  it('runs the throwaway backend scan, and a failure fails the job', () => {
    const step = ci.split(/\n {6}- /).find((s) => s.startsWith('name: Security scanner\n'));
    expect(step).toMatch(/\n {8}run: node scripts\/ci-backend\/scan\.mjs(\n|$)/);
    expect(step).not.toMatch(/continue-on-error/);
  });

  it('gets no database address in CI', () => {
    expect(ci).not.toMatch(/--db-url/);
    expect(ci).not.toMatch(/secrets\.\w*DB_URL/);
    // The backups and restore drill have their own; none of them scans.
    for (const file of workflows) expect(read(file), file).not.toMatch(/db advisors|DEV_SUPABASE_DB_URL/);
  });

  it('only ever connects to the throwaway database on the runner', () => {
    const addresses = scan.match(/postgres(?:ql)?:\/\/[^'`\s]+/g);
    expect(addresses.length).toBeGreaterThan(0);
    for (const address of addresses) expect(new URL(address).hostname).toBe('127.0.0.1');
    expect(scan).not.toMatch(/process\.env\.\w*DB_URL/);
  });

  it("hides addresses in the CLI's error output before printing it", () => {
    expect(scan).toMatch(/process\.stderr\.write\(redactConnectionStrings\(cli\.stderr\)\)/);
    expect(scan.match(/cli\.stderr/g)).toHaveLength(2); // that print, and judge()
  });
});
