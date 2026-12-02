const version = '8.1.1';
const baseUrl = `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${version}/`;
const binary = 'cli-proxy-api';
const license = Object.freeze({
    member: 'LICENSE', file: 'LICENSE-CLIProxyAPI.txt', bytes: 1116,
    sha256: '879792e89cf1bdd6a8d446033ec87e30496f97dcafc4656dc53f641509b346a6',
});

function release(arch, bytes, sha256, binaryBytes, binarySha256) {
    const file = `CLIProxyAPI_${version}_darwin_${arch}.tar.gz`;
    return Object.freeze({ file, url: baseUrl + file, bytes, sha256, member: binary, binaryBytes, binarySha256 });
}

const releases = Object.freeze({
    arm64: release('aarch64', 24861716, '7aa057791cd8894b991af8b54eeda83dc274a8eea4e496baa57e5dff5399170a',
        73075858, 'fdbd659819460c1dd578a0003df04e6756a5e224fef07798b94daeb2285f32c0'),
    x64: release('amd64', 26965727, 'f6ca532b4257f9a2e8ea149d53bb47ebdae3cb7eaa3cb7e349575dc8dc1d0945',
        80171720, '673e9f61aa396103c69b21a6619f9bbe13b415838c6a62038b10104a23543203'),
});

module.exports = { version, binary, license, releases };
