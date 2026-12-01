const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../desktop/builder.cjs');
const metadata = require('../package.json');

test('Windows builds use the private app identity, localized shortcuts and versioned installer', () => {
    assert.equal(config.appId, 'com.kaipaila.director');
    assert.equal(config.win.executableName, 'KaipailaDirector');
    assert.equal(config.productName, '开拍啦AI导演台');
    assert.equal(config.nsis.shortcutName, config.productName);
    assert.equal(config.nsis.uninstallDisplayName, config.productName + ' ' + metadata.shortVersion);
    assert.equal(config.nsis.artifactName, 'KaipailaDirector-Setup-' + metadata.shortVersion + '.${ext}');
    assert.equal(config.win.publish, undefined);
    assert.equal(config.publish, null);
});

test('macOS builds use a local DMG without an update manifest', () => {
    assert.deepEqual(config.mac.target, [{ target: 'dmg', arch: ['arm64', 'x64'] }]);
    for (const arch of ['arm64', 'x64']) {
        assert.match(metadata.scripts['desktop:pack:mac'], new RegExp('--' + arch + '\\b'));
        const runtime = config.electronDist({ platformName: 'darwin', arch });
        if (process.platform === 'darwin' && process.arch === arch) assert.ok(runtime);
        else assert.equal(runtime, null);
    }
    assert.equal(config.mac.identity, null);
    assert.equal(config.mac.executableName, 'KaipailaDirector');
    assert.equal(config.mac.artifactName, 'KaipailaDirector-' + metadata.shortVersion + '-${arch}.${ext}');
    assert.equal(config.dmg.writeUpdateInfo, false);
    assert.equal(config.mac.publish, undefined);
});

test('Linux produces the named x64 AppImage and tar archive without a publication target', () => {
    assert.deepEqual(config.linux.target, [{ target: 'AppImage', arch: ['x64'] }, { target: 'tar.gz', arch: ['x64'] }]);
    assert.equal(config.linux.executableName, 'KaipailaDirector');
    assert.equal(config.linux.artifactName, 'KaipailaDirector-' + metadata.shortVersion + '-linux-x64.${ext}');
    assert.equal(config.linux.publish, undefined);
});
