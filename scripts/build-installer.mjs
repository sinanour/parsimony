#!/usr/bin/env node
// Packages the standalone binary (npm run build:binary) as an installer for the platform this runs on:
//
//   Linux    build/installer/<name>.flatpak  a Flatpak bundle (needs flatpak and flatpak-builder)
//   macOS    build/installer/<name>.dmg      a disk image holding Parsimony.app
//   Windows  build/installer/<name>.msi      a Windows Installer package (needs the `wix` command of WiX Toolset 5
//                                            and Visual Studio's C compiler, e.g. the Build Tools)
//
//   npm run build:installer
//   npm run build:installer -- --name parsimony-1.2.3-macos-arm64   (default: parsimony-<version>-<os>-<arch>)
//
// On macOS and Windows the app is the desktop launcher (packaging/desktop/parsimony-desktop.c), compiled here: it
// runs `parsimony app --desktop` and shows Parsimony in a window of its own, and stops the server when it quits.
// On Linux the app menu entry runs `parsimony app`, which opens the browser. Either way the data is kept in the
// user's own Parsimony folder (backend-api/src/bin.ts). The files the installers are made from are in packaging/.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const packaging = path.join(root, 'packaging');
const icons = path.join(root, 'web-frontend', 'public', 'icons');
const out = path.join(root, 'build', 'installer');
const work = path.join(out, 'work');
const isWindows = process.platform === 'win32';
const APP_ID = 'io.github.sinanour.Parsimony';
const launcherSource = path.join(packaging, 'desktop', 'parsimony-desktop.c');
// The WebView2 SDK, for WebView2.h and the loader the Windows launcher links: pinned, and checked against this hash.
const WEBVIEW2 = { version: '1.0.4402.50', sha256: 'ce932a5fc2e49a050839434eec3d31f8ff0b7cb8e2ffcc79cb541b256f4b1f2b' };

const { values: args } = parseArgs({ options: { name: { type: 'string' } } });

function fail(message) {
  console.error(`build-installer: ${message}`);
  process.exit(1);
}

const run = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: 'inherit', cwd: root, ...opts });

/**
 * The system's bsdtar, which also unpacks .zip files: Windows' own tar.exe, not whichever tar comes first on the
 * PATH. Under Git Bash (the release workflow's shell) that is GNU tar, which reads D:\… as a remote host:path.
 */
const systemTar = () => (isWindows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar');

const binary = path.join(root, 'build', 'binary', isWindows ? 'parsimony.exe' : 'parsimony');
if (!fs.existsSync(binary)) fail(`${path.relative(root, binary)} is missing; run npm run build:binary first.`);
const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
// Windows Installer and macOS bundle versions are numbers only: 1.2.3-rc.1 becomes 1.2.3.
const numericVersion = /^\d+\.\d+\.\d+/.exec(version)?.[0] ?? fail(`the binary reports an unusable version: ${version}`);

const osName = { linux: 'linux', darwin: 'macos', win32: 'windows' }[process.platform] ?? fail(`no installer for ${process.platform}`);
const arch = process.platform === 'linux' ? ({ x64: 'x86_64', arm64: 'aarch64' }[process.arch] ?? process.arch) : process.arch;
const name = args.name || `parsimony-${version}-${osName}-${arch}`;

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
};

let installer;
if (process.platform === 'linux') installer = flatpak();
else if (process.platform === 'darwin') installer = dmg();
else installer = await msi();
fs.rmSync(work, { recursive: true, force: true });

const mb = (fs.statSync(installer).size / 1024 / 1024).toFixed(0);
console.log(`Built ${path.relative(root, installer)} (Parsimony ${version}, ${mb} MB)`);

function flatpak() {
  const files = path.join(work, 'files');
  copy(binary, path.join(files, 'parsimony'));
  copy(path.join(root, 'LICENSE'), path.join(files, 'LICENSE'));
  for (const f of [`${APP_ID}.desktop`, `${APP_ID}.metainfo.xml`]) copy(path.join(packaging, 'linux', f), path.join(files, f));
  copy(path.join(icons, 'parsimony-icon.svg'), path.join(files, 'parsimony-icon.svg'));
  for (const size of [16, 24, 32, 48, 64, 128, 256]) {
    copy(path.join(icons, `parsimony-${size}.png`), path.join(files, `parsimony-${size}.png`));
  }
  const manifest = path.join(work, `${APP_ID}.yml`);
  copy(path.join(packaging, 'linux', `${APP_ID}.yml`), manifest);

  const repo = path.join(work, 'repo');
  run('flatpak', ['remote-add', '--user', '--if-not-exists', 'flathub', 'https://dl.flathub.org/repo/flathub.flatpakrepo']);
  run(
    'flatpak-builder',
    ['--user', '--install-deps-from=flathub', '--force-clean', '--disable-rofiles-fuse', `--repo=${repo}`, path.join(work, 'app'), manifest],
    { cwd: work },
  );
  const file = path.join(out, `${name}.flatpak`);
  // --runtime-repo lets the user's software installer fetch the Freedesktop runtime from Flathub.
  run('flatpak', ['build-bundle', '--runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo', repo, file, APP_ID]);
  return file;
}

function dmg() {
  const volume = path.join(work, 'volume');
  const contents = path.join(volume, 'Parsimony.app', 'Contents');
  // The server (and command-line tools) and, as the bundle's executable, the launcher that shows it in a window.
  const server = path.join(contents, 'MacOS', 'parsimony');
  copy(binary, server);
  fs.chmodSync(server, 0o755);
  const macArch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  run('clang', [
    '-std=c2x', '-O2', '-Wall', '-Wextra', '-arch', macArch, '-mmacosx-version-min=13.5',
    '-framework', 'Cocoa', '-framework', 'WebKit',
    '-o', path.join(contents, 'MacOS', 'parsimony-desktop'),
    launcherSource,
  ]);
  const plist = fs.readFileSync(path.join(packaging, 'macos', 'Info.plist'), 'utf8').replaceAll('@VERSION@', numericVersion);
  fs.writeFileSync(path.join(contents, 'Info.plist'), plist);

  // The icon, rendered from the SVG at every size an .icns holds.
  const iconset = path.join(work, 'Parsimony.iconset');
  fs.mkdirSync(iconset);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const [scale, suffix] of [[1, ''], [2, '@2x']]) {
      const px = String(size * scale);
      const png = path.join(iconset, `icon_${size}x${size}${suffix}.png`);
      run('sips', ['-s', 'format', 'png', '-z', px, px, path.join(icons, 'parsimony-icon.svg'), '--out', png], { stdio: 'ignore' });
    }
  }
  fs.mkdirSync(path.join(contents, 'Resources'));
  run('iconutil', ['-c', 'icns', iconset, '-o', path.join(contents, 'Resources', 'Parsimony.icns')]);

  // Ad-hoc signatures, on the server and then over the whole bundle; the app is not notarized (see the README).
  run('codesign', ['--force', '--sign', '-', server]);
  run('codesign', ['--force', '--sign', '-', path.join(volume, 'Parsimony.app')]);
  fs.symlinkSync('/Applications', path.join(volume, 'Applications'));

  const file = path.join(out, `${name}.dmg`);
  // hdiutil now and then fails with "Resource busy" on CI machines; it succeeds when tried again.
  for (let attempt = 1; ; attempt++) {
    try {
      run('hdiutil', ['create', '-volname', 'Parsimony', '-srcfolder', volume, '-fs', 'HFS+', '-format', 'UDZO', '-ov', file]);
      return file;
    } catch (e) {
      if (attempt === 3) throw e;
      console.log(`hdiutil failed; trying again (${attempt}/3)`);
      execFileSync('sleep', ['5']);
    }
  }
}

async function msi() {
  const ico = path.join(work, 'parsimony.ico');
  fs.writeFileSync(ico, icoFile([16, 24, 32, 48, 64, 128, 256].map((size) => [size, fs.readFileSync(path.join(icons, `parsimony-${size}.png`))])));
  const launcher = await windowsLauncher(ico);
  const file = path.join(out, `${name}.msi`);
  run('wix', [
    'build',
    path.join(packaging, 'windows', 'parsimony.wxs'),
    '-arch',
    process.arch === 'arm64' ? 'arm64' : 'x64',
    '-d',
    `Version=${numericVersion}`,
    '-d',
    `Binary=${binary}`,
    '-d',
    `Launcher=${launcher}`,
    '-d',
    `Icon=${ico}`,
    '-d',
    `License=${path.join(root, 'LICENSE')}`,
    '-o',
    file,
  ]);
  return file;
}

/** Compiles the desktop launcher, parsimony-desktop.exe, with MSVC and the WebView2 SDK. */
async function windowsLauncher(ico) {
  const sdk = await webview2Sdk();
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const env = msvcEnvironment(arch);
  const rc = path.join(work, 'parsimony-desktop.rc');
  fs.writeFileSync(rc, `1 ICON "${ico.replaceAll('\\', '\\\\')}"\n`); // the window's and taskbar's icon
  const res = path.join(work, 'parsimony-desktop.res');
  run('rc', ['/nologo', '/fo', res, rc], { env });
  const exe = path.join(work, 'parsimony-desktop.exe');
  run(
    'cl',
    [
      '/nologo', '/std:c11', '/O2', '/W3', '/MT', '/D_CRT_SECURE_NO_WARNINGS',
      `/I${path.join(sdk, 'build', 'native', 'include')}`,
      launcherSource, res,
      `/Fe${exe}`, `/Fo${work}${path.sep}`,
      '/link', '/SUBSYSTEM:WINDOWS', path.join(sdk, 'build', 'native', arch, 'WebView2LoaderStatic.lib'),
    ],
    { env, cwd: work },
  );
  return exe;
}

/** The WebView2 SDK (the Microsoft.Web.WebView2 NuGet package), downloaded once into build/webview2/. */
async function webview2Sdk() {
  const dir = path.join(root, 'build', 'webview2', WEBVIEW2.version);
  if (fs.existsSync(path.join(dir, 'build', 'native', 'include', 'WebView2.h'))) return dir;
  const url = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${WEBVIEW2.version}/microsoft.web.webview2.${WEBVIEW2.version}.nupkg`;
  console.log(`Downloading the WebView2 SDK ${WEBVIEW2.version}`);
  const res = await fetch(url);
  if (!res.ok) fail(`GET ${url}: HTTP ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  const actual = crypto.createHash('sha256').update(data).digest('hex');
  if (actual !== WEBVIEW2.sha256) fail(`the WebView2 SDK's SHA-256 ${actual} does not match the pinned ${WEBVIEW2.sha256}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const nupkg = path.join(dir, 'package.zip');
  fs.writeFileSync(nupkg, data);
  run(systemTar(), ['-xf', nupkg, '-C', dir]); // a .nupkg is a zip
  fs.rmSync(nupkg);
  return dir;
}

/** The environment for cl and rc: this one if they are on the PATH (a Developer prompt), else Visual Studio's. */
function msvcEnvironment(arch) {
  try {
    execFileSync('where', ['cl'], { stdio: 'ignore' });
    return process.env;
  } catch {
    // Not a Developer prompt: find Visual Studio (or its Build Tools) and take the environment vcvarsall.bat sets up.
  }
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) fail('cannot find Visual Studio; install it or its Build Tools with the C++ workload.');
  const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8' }).trim();
  const vcvars = vs && path.join(vs, 'VC', 'Auxiliary', 'Build', 'vcvarsall.bat');
  if (!vcvars || !fs.existsSync(vcvars)) fail('cannot find Visual Studio\'s C compiler; install the C++ workload.');
  const hostArch = arch === 'arm64' && process.arch !== 'arm64' ? 'x64_arm64' : arch;
  const output = execFileSync('cmd.exe', ['/d', '/s', '/c', `""${vcvars}" ${hostArch} >nul && set"`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  });
  const env = {};
  for (const line of output.split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}

/** A Windows .ico holding the given PNG images ([size, data] pairs). */
function icoFile(images) {
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(([size, data], i) => {
    const entry = 6 + 16 * i;
    header.writeUInt8(size % 256, entry); // 0 means 256
    header.writeUInt8(size % 256, entry + 1);
    header.writeUInt16LE(1, entry + 4); // colour planes
    header.writeUInt16LE(32, entry + 6); // bits per pixel
    header.writeUInt32LE(data.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([header, ...images.map(([, data]) => data)]);
}
