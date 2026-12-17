const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const script = fs.readFileSync(path.join(ROOT, 'scripts', 'installer-smoke.ps1'), 'utf8');
const buildWorkflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'build.yml'), 'utf8');
const releaseWorkflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');

describe('installer smoke script', () => {
  test('refuses to run outside a disposable GitHub Actions runner', () => {
    expect(script).toContain("if ($env:GITHUB_ACTIONS -ne 'true')");
    expect(script).toContain('only runs on a disposable GitHub Actions runner');
    expect(script).not.toContain('CLIPSEND_ALLOW_LOCAL');
  });

  test('installs silently, checks packaged files, and uninstalls silently', () => {
    expect(script).toContain('"/S /D=$installDir"');
    for (const relative of [
      'ClipSend.exe',
      'resources\\app.asar',
      'resources\\app.asar.unpacked\\bin',
      'ffmpeg.exe',
      'ffprobe.exe',
      'gifski.exe'
    ]) {
      expect(script).toContain(relative);
    }
    expect(script).toContain('Microsoft\\Windows\\SendTo\\ClipSend.lnk');
    expect(script).toContain('SystemFileAssociations');
    expect(script).toContain('ClipSendCompress');
    expect(script).toContain('Compress with ClipSend');
    expect(script).toContain('ffmpeg');
    expect(script).toContain("ArgumentList '/S'");
    expect(script).toContain('Wait-Until');
    expect(script).toContain('finally');
  });

  test('the installer smoke step runs in PR CI and release CI after the build', () => {
    for (const workflow of [buildWorkflow, releaseWorkflow]) {
      const buildIndex = workflow.indexOf('run: npm run build');
      const smokeIndex = workflow.indexOf('scripts/installer-smoke.ps1');
      expect(buildIndex).toBeGreaterThan(-1);
      expect(smokeIndex).toBeGreaterThan(buildIndex);
    }
    expect(buildWorkflow).toMatch(/Smoke test installer[\s\S]*shell: pwsh[\s\S]*scripts\/installer-smoke\.ps1/);
    expect(releaseWorkflow).toMatch(/Smoke test installer[\s\S]*shell: pwsh[\s\S]*scripts\/installer-smoke\.ps1/);
  });
});
