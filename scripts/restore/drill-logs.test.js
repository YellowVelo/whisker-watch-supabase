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
if [ "$step" = move ]; then
  printf '%s\\n' "$3" "$4" >> "$CALLS.moves"
  if [ "$FAIL_STEP" = move-nth ] && [ "$(wc -l < "$CALLS.moves")" -eq 4 ]; then
    echo "An error occurred (SlowDown): $3" >&2
    exit "$FAIL_CODE"
  fi
fi
if [ "$FAIL_STEP" = "killed-$step" ]; then
  echo "$leak" >&2
  kill -9 $$
fi
if [ "$FAIL_STEP" = "$step" ]; then
  echo "$FAIL_TEXT: $leak" >&2
  echo "fatal error: https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com/$BUCKET/$GONE_KEY"
  exit "$FAIL_CODE"
fi
case "$step" in
  download)
    while IFS= read -r f; do
      mkdir -p "$4/$(dirname "$f")"
      echo x > "$4/$f"
    done < live-list
    echo "download: s3://uploads/$LIVE_FILE to $4/$LIVE_FILE" ;;
  upload) echo "upload: $3/$LIVE_FILE to $leak" ;;
  list) cat backup-list ;;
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
# The listing arrives as a file (last argument) or on standard input.
if [ -f "\${@: -1}" ]; then cat "\${@: -1}"; else cat; fi
`;

let dir;
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

// Stand-ins for the local tools, added only when a test wants one to fail.
const TOOL_STUBS = {
  find: `echo "find: cannot read './$LIVE_FILE'" >&2; exit 1`,
  // Fails only on the sort of the R2 listing, not the one inside the file listing.
  sort: `case "\${@: -1}" in *.listed) echo "sort: failed" >&2; exit 2 ;; esac; exec /usr/bin/sort "$@"`,
  wc: `echo "wc: failed" >&2; exit 3`,
  comm: `echo "comm: failed" >&2; exit 4`,
};

function runBackup({
  failStep = '',
  failText = 'An error occurred (AccessDenied)',
  failCode = 1,
  live = [LIVE_FILE],
  backup = [`uploads/${LIVE_FILE}`, GONE_KEY],
  failTool = '',
  env = {},
} = {}) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-'));
  for (const [name, body] of [['aws', AWS_STUB], ['jq', JQ_STUB]]) {
    fs.writeFileSync(path.join(dir, name), body, { mode: 0o755 });
  }
  if (failTool) {
    fs.writeFileSync(path.join(dir, failTool), `#!/usr/bin/env bash\n${TOOL_STUBS[failTool]}\n`, { mode: 0o755 });
  }
  const lines = (list) => list.map((l) => `${l}\n`).join('');
  fs.writeFileSync(path.join(dir, 'live-list'), lines(live));
  fs.writeFileSync(path.join(dir, 'backup-list'), lines(backup));
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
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
      TMPDIR: posix(tmp),
      ...env,
    },
  });
  const moves = fs.existsSync(`${calls}.moves`)
    ? fs.readFileSync(`${calls}.moves`, 'utf8').replace(/\n$/, '').split('\n')
    : [];
  return {
    moves,
    leftovers: fs.readdirSync(tmp),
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

describe('photo backup still behaves the same around the log change (spec 0094)', () => {
  const keys = (n) => Array.from({ length: n }, (_, i) => `uploads/${OWNER}/gone-${i}.pdf`);
  const kept = `uploads/${LIVE_FILE}`;

  it('moves keys with spaces and shell characters as single, unchanged arguments', () => {
    const live = [LIVE_FILE, `${OWNER}/my dog (1).jpg`, `${OWNER}/a  b.pdf`];
    const gone = [
      `uploads/${OWNER}/old vet  invoice.pdf`,
      `uploads/${OWNER}/ leading and trailing `,
      `uploads/${OWNER}/$HOME [x] * 'q' ; & .pdf`,
      `uploads/${OWNER}/back\\slash %s.pdf`,
      `uploads/${OWNER}/-n`,
    ];
    const r = runBackup({ live, backup: [...live.map((f) => `uploads/${f}`), ...gone] });
    expect(r.status, r.log).toBe(0);
    expectNothingPrivate(r.log);
    expect(r.log).toContain('live files: 3, backup copies: 8, to move: 5');
    const expected = gone.map((k) => [`s3://${BUCKET}/${k}`, `s3://${BUCKET}/deleted/${k}`]);
    const pairs = [];
    for (let i = 0; i < r.moves.length; i += 2) pairs.push([r.moves[i], r.moves[i + 1]]);
    expect(pairs.sort()).toEqual(expected.sort());
  });

  it('a failure part-way through the moves stops there and keeps the exit code', () => {
    const r = runBackup({ failStep: 'move-nth', failCode: 255, backup: [kept, ...keys(4)] });
    expect(r.status, r.log).toBe(255);
    expectNothingPrivate(r.log);
    expect(r.log).toContain('ERROR: move to deleted/ failed (exit 255: SlowDown)');
    expect(r.log).not.toContain('== Done ==');
    expect(r.moves).toHaveLength(4);
  });

  it('safety stop: no files in Supabase moves nothing', () => {
    const r = runBackup({ live: [] });
    expect(r.status, r.log).toBe(1);
    expectNothingPrivate(r.log);
    expect(r.log).toContain('SAFETY STOP: Supabase listed no files. Nothing moved.');
    expect(r.moves).toEqual([]);
  });

  it('safety stop: more than half and more than 50 moves nothing', () => {
    const r = runBackup({ backup: [kept, ...keys(51)] });
    expect(r.status, r.log).toBe(1);
    expectNothingPrivate(r.log);
    expect(r.log).toContain('SAFETY STOP: would move 51 of 52 backup copies. Nothing moved.');
    expect(r.moves).toEqual([]);
  });

  it('allow_large_prune overrides the safety stop', () => {
    const r = runBackup({ backup: [kept, ...keys(51)], env: { ALLOW_LARGE_PRUNE: '1' } });
    expect(r.status, r.log).toBe(0);
    expectNothingPrivate(r.log);
    expect(r.moves).toHaveLength(102);
  }, 60000);

  it('an empty backup moves nothing and finishes', () => {
    const r = runBackup({ backup: [] });
    expect(r.status, r.log).toBe(0);
    expect(r.log).toContain('live files: 1, backup copies: 0, to move: 0');
    expect(r.moves).toEqual([]);
  });

  it.each([
    ['find', 1],
    ['sort', 2],
    ['wc', 3],
    ['comm', 4],
  ])('a failed %s stops the run with its exit code and moves nothing', (failTool, code) => {
    const r = runBackup({ failTool });
    expect(r.status, r.log).toBe(code);
    expectNothingPrivate(r.log);
    expect(r.log).not.toContain('== Done ==');
    expect(r.moves).toEqual([]);
    expect(r.leftovers).toEqual([]);
  });

  it.each(['download', 'upload', 'list', 'move'])('a killed %s leaks nothing and exits 137', (step) => {
    const r = runBackup({ failStep: `killed-${step}` });
    expect(r.status, r.log).toBe(137);
    expectNothingPrivate(r.log);
    expect(r.log).not.toContain('== Done ==');
  });

  it.each(['', 'download', 'upload', 'list', 'jq', 'move'])('leaves no temporary files behind (failure: "%s")', (failStep) => {
    expect(runBackup({ failStep }).leftovers).toEqual([]);
  });
});
