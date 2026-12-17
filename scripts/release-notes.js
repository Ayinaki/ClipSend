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

/** Release tag a changelog version names, or null for legacy non-version headings. */
function releaseTagForEntry(entry) {
  if (!entry || typeof entry !== 'object' || typeof entry.version !== 'string') return null;
  const match = entry.version.trim().match(/^(v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=$|[:\s])/);
  return match ? match[1] : null;
}

/** Refuse to publish notes when the release tag and the newest entry disagree. */
function verifyReleaseTag(tag, entry) {
  const expected = releaseTagForEntry(entry);
  if (!expected) {
    throw new Error('Newest changelog entry does not start with a release tag');
  }
  if (tag !== expected) {
    throw new Error(`Release tag ${tag} does not match newest changelog entry ${expected}`);
  }
}

/**
 * Build the release body for the CLI. --tag takes priority; otherwise a tag
 * push supplies GITHUB_REF_TYPE=tag and GITHUB_REF_NAME, so release.yml does
 * not need to pass the tag by hand. Manual branch runs skip the tag check.
 */
function buildReleaseOutput(argv = process.argv.slice(2), env = process.env) {
  const changelog = loadChangelog();
  const notes = latestReleaseNotes(changelog);
  if (!notes) throw new Error('No usable latest entry in renderer/changelog-data.js');

  let tag = env.GITHUB_REF_TYPE === 'tag' && env.GITHUB_REF_NAME ? env.GITHUB_REF_NAME : null;
  const tagIndex = argv.indexOf('--tag');
  if (tagIndex !== -1) {
    tag = argv[tagIndex + 1] || null;
    if (!tag) throw new Error('Missing value for --tag');
  }
  if (tag) verifyReleaseTag(tag, changelog[0]);
  return notes;
}

if (require.main === module) {
  try {
    process.stdout.write(buildReleaseOutput());
  } catch (error) {
    console.error(`release-notes: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  loadChangelog,
  formatReleaseNotes,
  latestReleaseNotes,
  releaseTagForEntry,
  verifyReleaseTag,
  buildReleaseOutput
};
