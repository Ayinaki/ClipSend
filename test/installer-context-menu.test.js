const fs = require('fs');
const path = require('path');
const pkg = require('../package.json');
const { VIDEO_EXTENSIONS } = require('../main/open-file');

// The Explorer verb lives in the NSIS include, so this file reads it the way
// the installer does. A registry write cannot be unit-tested; this checks that
// the script the build ships asks Windows for the entry, and that uninstall
// takes every key back.

const NSH_PATH = path.join(__dirname, '..', 'build', 'installer.nsh');
const nsh = fs.readFileSync(NSH_PATH, 'utf8');

function macroBody(name) {
  const match = nsh.match(new RegExp(`!macro\\s+${name}\\b([\\s\\S]*?)!macroend`, 'i'));
  return match ? match[1] : '';
}

describe('Explorer context-menu verb', () => {
  test('the electron-builder config compiles the include and claims no default handlers', () => {
    expect(pkg.build.nsis.include).toBe('build/installer.nsh');
    expect(pkg.build.fileAssociations).toBeUndefined();
    expect(fs.existsSync(NSH_PATH)).toBe(true);
  });

  test('installer.nsh registers no per-user Open With ProgID', () => {
    expect(nsh).not.toContain('Software\\Classes\\Applications');
    expect(nsh).not.toContain('SupportedTypes');
  });

  test('install registers the verb for every video extension', () => {
    const install = macroBody('customInstall');
    for (const ext of VIDEO_EXTENSIONS) {
      expect(install).toContain(`!insertmacro clipsendWriteVerb ".${ext}"`);
    }
  });

  test('the verb is named, sets its own icon, and passes the clicked file', () => {
    const verb = macroBody('clipsendWriteVerb');
    expect(verb).toContain('SystemFileAssociations\\${ext}\\shell\\ClipSendCompress');
    expect(verb).toContain('"MUIVerb" "Compress with ClipSend"');
    expect(verb).toContain('$INSTDIR\\ClipSend.exe');
    // Player launches the verb once per selected file with "%1"; the app joins
    // launches that arrive together, so a multi-select still becomes one merge.
    expect(verb).toContain('"MultiSelectModel" "Player"');
    expect(verb).toContain('$\\"%1$\\"');
  });

  test('the verb never claims a default handler for an extension', () => {
    for (const ext of VIDEO_EXTENSIONS) {
      expect(nsh).not.toContain(`"Software\\Classes\\.${ext}"`);
    }
  });

  test('uninstall removes every key install wrote', () => {
    const uninstall = macroBody('customUnInstall');
    const remove = macroBody('clipsendDeleteVerb');
    for (const ext of VIDEO_EXTENSIONS) {
      expect(uninstall).toContain(`!insertmacro clipsendDeleteVerb ".${ext}"`);
    }
    expect(remove).toContain(
      'DeleteRegKey HKCU "Software\\Classes\\SystemFileAssociations\\${ext}\\shell\\ClipSendCompress"'
    );
  });

  test('the hardcoded per-user paths are only shipped by a per-user install', () => {
    // Per-machine installs write HKLM and $PROGRAMDATA, not the HKCU and $APPDATA paths below.
    const perMachine = pkg.build.nsis.perMachine === true;
    expect(perMachine && /(?:\bHKCU\b|\$APPDATA)/.test(nsh)).toBe(false);
  });
});
