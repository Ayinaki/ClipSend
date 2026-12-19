const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  loadChangelog,
  formatReleaseNotes,
  latestReleaseNotes,
  releaseTagForEntry,
  verifyReleaseTag,
  buildReleaseOutput
} = require('../scripts/release-notes');

const script = path.join(__dirname, '..', 'scripts', 'release-notes.js');

describe('release notes script', () => {
  test('formats the newest changelog entry as a release body', () => {
    const notes = latestReleaseNotes(loadChangelog());
    expect(notes).toMatch(/^## v\d+\.\d+\.\d+/);
    expect(notes).toContain('\nDecember 2026\n');
    expect(notes).toContain('\n- ');
    expect(notes.endsWith('\n')).toBe(true);
  });

  test('formats a synthetic entry and skips its date when missing', () => {
    expect(formatReleaseNotes({
      version: 'v9.9.9: Test Entry',
      date: 'January 2027',
      changes: ['Fix: one thing.', 'Feature: another thing.']
    })).toBe('## v9.9.9: Test Entry\n\nJanuary 2027\n\n- Fix: one thing.\n- Feature: another thing.\n');

    expect(formatReleaseNotes({ version: 'v9.9.9', changes: ['Plain.'] }))
      .toBe('## v9.9.9\n\n- Plain.\n');
  });

  test('rejects a missing or empty entry', () => {
    expect(formatReleaseNotes(null)).toBeNull();
    expect(formatReleaseNotes({ version: 'v1', changes: [] })).toBeNull();
    expect(formatReleaseNotes({ version: '', changes: ['x'] })).toBeNull();
    expect(latestReleaseNotes([])).toBeNull();
    expect(latestReleaseNotes(null)).toBeNull();
  });

  test('loads a changelog file in a bare sandbox', () => {
    const filePath = path.join(os.tmpdir(), `clipsend-notes-${process.pid}-${Date.now()}.js`);
    fs.writeFileSync(filePath, 'window.changelogData = [{ "version": "v1.0.0", "changes": ["One change."] }];\n');
    try {
      expect(loadChangelog(filePath)).toEqual([{ version: 'v1.0.0', changes: ['One change.'] }]);
    } finally {
      fs.rmSync(filePath, { force: true });
    }
  });

  test('extracts the release tag from a changelog version', () => {
    expect(releaseTagForEntry({ version: 'v2.6.7: Timelapse Crop Fixes' })).toBe('v2.6.7');
    expect(releaseTagForEntry({ version: 'v3.0.0' })).toBe('v3.0.0');
    expect(releaseTagForEntry({ version: 'v3.1.0-beta.1: Preview' })).toBe('v3.1.0-beta.1');
    expect(releaseTagForEntry({ version: 'Phase 1: Old Heading' })).toBeNull();
    expect(releaseTagForEntry({})).toBeNull();
    expect(releaseTagForEntry(null)).toBeNull();
  });

  test('verifies the release tag against the newest entry', () => {
    const newest = loadChangelog()[0];
    const tag = releaseTagForEntry(newest);
    expect(() => verifyReleaseTag(tag, newest)).not.toThrow();
    expect(() => verifyReleaseTag('v0.0.0', newest))
      .toThrow(`Release tag v0.0.0 does not match newest changelog entry ${tag}`);
    expect(() => verifyReleaseTag('v9.9.9', { version: 'Phase 1: Old Heading' }))
      .toThrow('Newest changelog entry does not start with a release tag');
  });

  test('builds output for matching tags and rejects mismatches', () => {
    const tag = releaseTagForEntry(loadChangelog()[0]);
    expect(buildReleaseOutput(['--tag', tag], {})).toMatch(/^## v\d+\.\d+\.\d+/);
    expect(() => buildReleaseOutput(['--tag', 'v0.0.0'], {}))
      .toThrow('does not match newest changelog entry');
    expect(() => buildReleaseOutput([], { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.0.0' }))
      .toThrow('does not match newest changelog entry');
    expect(buildReleaseOutput([], { GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'main' }))
      .toMatch(/^## v\d+\.\d+\.\d+/);
    expect(() => buildReleaseOutput(['--tag'], {})).toThrow('Missing value for --tag');
  });

  test('prints the latest entry when run as a script', () => {
    const output = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    expect(output).toMatch(/^## v\d+\.\d+\.\d+/);
    expect(output).toContain('\n- ');
  });

  test('CLI exits non-zero when the tag does not match', () => {
    const tag = releaseTagForEntry(loadChangelog()[0]);
    const ok = spawnSync(process.execPath, [script, '--tag', tag], { encoding: 'utf8' });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/^## v\d+\.\d+\.\d+/);

    const bad = spawnSync(process.execPath, [script, '--tag', 'v0.0.0'], { encoding: 'utf8' });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain('does not match newest changelog entry');

    const byEnv = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      env: { ...process.env, GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v0.0.0' }
    });
    expect(byEnv.status).not.toBe(0);
    expect(byEnv.stderr).toContain('does not match newest changelog entry');
  });
});
