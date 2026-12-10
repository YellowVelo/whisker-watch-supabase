// Spec 0094 (FR1, AC1): the repo is public, so the photo backup's run log is
// too. These run the real scripts/backup-storage.sh with stand-in `aws` and
// `jq` commands that print file paths the way the real ones do, and check that
// none of it reaches the log, on success or on any failure.
import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../..');
const posix = (p) => p.replace(/\\/g, '/');

// On Windows a bare `bash` can be WSL's, so use the one that ships with Git.
function findBash() {
  if (process.platform !== 'win32') return 'bash';
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  return path.resolve(execPath, '../../../bin/bash.exe');
}

const OWNER = '3f1c9a52-7b4e-4d21-9c0a-1e6f8b2d5a77';
const LIVE_FILE = `${OWNER}/rex-photo.jpg`;
const GONE_KEY = `uploads/${OWNER}/old-vet-invoice.pdf`;
const ACCOUNT = 'acct0123456789';
const BUCKET = 'secret-backup-bucket';
const PRIVATE = [OWNER, 'rex-photo', 'old-vet-invoice', ACCOUNT, BUCKET, 's3://', 'uploads/', 'r2.cloudflarestorage.com', 'supabase.example'];

const AWS_STUB = `#!/usr/bin/env bash
case "$1 $2 $3" in
  "s3 sync s3://uploads") step=download ;;
  "s3 sync "*) step=upload ;;
  "s3api list-objects-v2 "*) step=list ;;
  "s3 mv "*) step=move ;;
  *) step=unexpected ;;
esac
echo "$step $AWS_ACCESS_KEY_ID $*" >> "$CALLS"
leak="s3://$BUCKET/uploads/$LIVE_FILE"
if [ "$FAIL_STEP" = "$step" ]; then
  echo "$FAIL_TEXT: $leak" >&2
  echo "fatal error: https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com/$BUCKET/$GONE_KEY"
  exit "$FAIL_CODE"
fi
case "$step" in
  download)
    mkdir -p "$4/$(dirname "$LIVE_FILE")"
    echo x > "$4/$LIVE_FILE"
    echo "download: s3://uploads/$LIVE_FILE to $4/$LIVE_FILE" ;;
  upload) echo "upload: $3/$LIVE_FILE to $leak" ;;
  list) printf 'uploads/%s\\n%s\\n' "$LIVE_FILE" "$GONE_KEY" ;;
  move) echo "move: $3 to $4"; echo "warning: $3" >&2 ;;
  *) exit 99 ;;
esac
`;

// The stand-in listing is already one key per line, so jq just passes it on.
const JQ_STUB = `#!/usr/bin/env bash
if [ "$FAIL_STEP" = jq ]; then
  echo "jq: error: Cannot iterate over string (\\"$GONE_KEY\\")" >&2
  exit 5
fi
cat "\${@: -1}"
`;

let dir;
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function runBackup({ failStep = '', failText = 'An error occurred (AccessDenied)', failCode = 1 } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
  for (const [name, body] of [['aws', AWS_STUB], ['jq', JQ_STUB]]) {
    fs.writeFileSync(path.join(dir, name), body, { mode: 0o755 });
  }
  // A Windows checkout may have CRLF line endings, which bash can't run.
  const script = fs.readFileSync(path.join(root, 'scripts/backup-storage.sh'), 'utf8').replace(/\r\n/g, '\n');
  fs.writeFileSync(path.join(dir, 'backup-storage.sh'), script);
  const calls = path.join(dir, 'calls');

  const run = spawnSync(findBash(), ['-c', 'cd "$1" && PATH="$PWD:$PATH" exec bash backup-storage.sh', 'bash', posix(dir)], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SUPABASE_STORAGE_S3_ACCESS_KEY_ID: 'supabase-key',
      SUPABASE_STORAGE_S3_SECRET_ACCESS_KEY: 'x',
      SUPABASE_STORAGE_S3_ENDPOINT: 'https://supabase.example/storage/v1/s3',
      R2_ACCOUNT_ID: ACCOUNT,
      R2_STORAGE_ACCESS_KEY_ID: 'r2-key',
      R2_STORAGE_SECRET_ACCESS_KEY: 'x',
      R2_STORAGE_BUCKET_NAME: BUCKET,
      BUCKET,
      LIVE_FILE,
      GONE_KEY,
      CALLS: posix(calls),
      FAIL_STEP: failStep,
      FAIL_TEXT: failText,
      FAIL_CODE: String(failCode),
    },
  });
  return {
    status: run.status,
    log: run.stdout + run.stderr,
    calls: fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : [],
  };
}

function expectNothingPrivate(log) {
  for (const value of PRIVATE) expect(log).not.toContain(value);
}

describe('photo backup log holds no file paths or IDs (spec 0094, AC1)', () => {
  it('success: prints step names and counts only, and still moves the deleted file', () => {
    const r = runBackup();
    expect(r.status, r.log).toBe(0);
    expectNothingPrivate(r.log);
    expect(r.log.trim().split('\n')).toEqual([
      '== Downloading from Supabase Storage ==',
      '== Uploading to R2 (additive) ==',
      '== Moving backup copies of deleted files to deleted/ ==',
      'live files: 1, backup copies: 2, to move: 1',
      '== Done ==',
    ]);
    expect(r.calls.map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual([
      'download supabase-key',
      'upload r2-key',
      'list r2-key',
      'move r2-key',
    ]);
    expect(r.calls[3]).toContain(`s3://${BUCKET}/${GONE_KEY} s3://${BUCKET}/deleted/${GONE_KEY}`);
  });

  it.each([
    ['download', 'download from Supabase Storage', 1],
    ['upload', 'upload to R2', 2],
    ['list', 'listing the R2 backup', 254],
    ['move', 'move to deleted/', 1],
  ])('a failed %s names the step, exit code and error class only', (failStep, step, failCode) => {
    const r = runBackup({ failStep, failCode });
    expect(r.status, r.log).toBe(failCode);
    expectNothingPrivate(r.log);
    expect(r.log).toContain(`ERROR: ${step} failed (exit ${failCode}: AccessDenied)`);
    expect(r.log).not.toContain('== Done ==');
    // Nothing after the failed command runs.
    expect(r.calls.at(-1).split(' ')[0]).toBe(failStep);
  });

  it('a failed read of the listing (jq) shows no key and moves nothing', () => {
    const r = runBackup({ failStep: 'jq' });
    expect(r.status, r.log).toBe(5);
    expectNothingPrivate(r.log);
    expect(r.log).toContain('ERROR: reading the R2 listing failed (exit 5: unrecognised error)');
    expect(r.calls.some((c) => c.startsWith('move '))).toBe(false);
  });

  it.each([
    ['Could not connect to the endpoint URL', 'could not connect'],
    ['Read timeout on endpoint URL', 'timed out'],
    ['something nobody has seen before', 'unrecognised error'],
  ])('error text "%s" is reported as "%s"', (failText, errorClass) => {
    const r = runBackup({ failStep: 'download', failText });
    expectNothingPrivate(r.log);
    expect(r.log).toContain(`(exit 1: ${errorClass})`);
  });
});
