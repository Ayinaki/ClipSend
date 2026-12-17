// Build the GitHub release body from the newest renderer/changelog-data.js
// entry, so the release notes match what the app shows under Changelog.
// release.yml pipes stdout straight into the release's body_path.
//
// The changelog is a browser script (window.changelogData = [...]), not a
// CommonJS module, so it is evaluated in a bare vm context with only `window`
// defined. That keeps this independent of DOM globals and of the app bundle.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DEFAULT_CHANGELOG_PATH = path.join(__dirname, '..', 'renderer', 'changelog-data.js');

function loadChangelog(filePath = DEFAULT_CHANGELOG_PATH) {
  const source = fs.readFileSync(filePath, 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox, { timeout: 1000 });
  return Array.isArray(sandbox.window.changelogData) ? sandbox.window.changelogData : null;
}

function formatReleaseNotes(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const version = typeof entry.version === 'string' ? entry.version.trim() : '';
  const changes = Array.isArray(entry.changes)
    ? entry.changes.map(change => String(change).trim()).filter(Boolean)
    : [];
  if (!version || changes.length === 0) return null;

  const lines = [`## ${version}`];
  const date = typeof entry.date === 'string' ? entry.date.trim() : '';
  if (date) lines.push('', date);
  lines.push('');
  for (const change of changes) lines.push(`- ${change}`);
  return lines.join('\n') + '\n';
}

function latestReleaseNotes(changelog) {
  if (!Array.isArray(changelog) || changelog.length === 0) return null;
  return formatReleaseNotes(changelog[0]);
}

if (require.main === module) {
  try {
    const notes = latestReleaseNotes(loadChangelog());
    if (!notes) throw new Error('No usable latest entry in renderer/changelog-data.js');
    process.stdout.write(notes);
  } catch (error) {
    console.error(`release-notes: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { loadChangelog, formatReleaseNotes, latestReleaseNotes };
