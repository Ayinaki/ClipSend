const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { loadChangelog, formatReleaseNotes, latestReleaseNotes } = require('../scripts/release-notes');

describe('release notes script', () => {
  test('formats the newest changelog entry as a release body', () => {
    const notes = latestReleaseNotes(loadChangelog());
    expect(notes).toMatch(/^## v2\.6\.\d+/);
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

  test('prints the latest entry when run as a script', () => {
    const script = path.join(__dirname, '..', 'scripts', 'release-notes.js');
    const output = execFileSync(process.execPath, [script], { encoding: 'utf8' });
    expect(output).toMatch(/^## v2\.6\.\d+/);
    expect(output).toContain('\n- ');
  });
});
