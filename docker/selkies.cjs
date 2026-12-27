'use strict';

const fs = require('fs/promises');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

async function waitForFile(file, stopping) {
  for (let attempt = 0; attempt < 100 && !stopping(); attempt++) {
    try { await fs.access(file); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Browser display service did not become ready: ' + file);
}

async function waitForWindowManager(stopping) {
  const deadline = Date.now() + 10000;
  let detail = '_NET_SUPPORTING_WM_CHECK is not set';
  while (!stopping() && Date.now() < deadline) {
    try {
      const { stdout } = await execFileAsync('xprop', ['-display', ':99', '-root', '_NET_SUPPORTING_WM_CHECK'],
        { timeout: 1000, env: { ...process.env, LC_ALL: 'C' } });
      const windowId = stdout.match(/window id # (0x[0-9a-f]+)/i);
      if (windowId && Number(windowId[1]) !== 0) return;
      detail = stdout.trim();
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('xprop is missing; rebuild the runtime and app images to install x11-utils');
      detail = (error.stderr || error.message).trim();
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Browser window manager did not become ready on :99: ' + detail);
}

async function startSelkies({ start, stopping, state, deviceScaleFactor }) {
  // Match Chromium's rendering density; increasing only the screen adds space, not detail.
  const dimensions = [1920 * deviceScaleFactor, 1080 * deviceScaleFactor];
  const geometry = dimensions.join('x');
  start('Xvfb', [':99', '-screen', '0', geometry + 'x24', '-nolisten', 'tcp', '-ac']);
  await waitForFile('/tmp/.X11-unix/X99', stopping);
  // Apply the browser window rule before Chromium creates or restores windows.
  start('openbox', ['--config-file', __dirname + '/openbox.xml', '--sm-disable']);
  // Query the window manager registered on this fresh X server, without an autostart marker.
  await waitForWindowManager(stopping);
  start('/opt/selkies/bin/selkies', [], {
    SELKIES_ADDR: '0.0.0.0', SELKIES_PORT: '10000', SELKIES_MODE: 'websockets', SELKIES_ENABLE_DUAL_MODE: 'false',
    SELKIES_ENABLE_HTTPS: 'true', SELKIES_HTTPS_CERT: state + '/tls/selkies.crt', SELKIES_HTTPS_KEY: state + '/tls/selkies.key',
    SELKIES_ENCODER: process.env.SELKIES_ENCODER || 'jpeg',
    SELKIES_ENABLE_BASIC_AUTH: process.env.SELKIES_ENABLE_BASIC_AUTH || 'false',
    SELKIES_AUDIO_ENABLED: 'false', SELKIES_GAMEPAD_ENABLED: 'false',
    SELKIES_MANUAL_RESOLUTION: 'true', SELKIES_MANUAL_WIDTH: String(dimensions[0]), SELKIES_MANUAL_HEIGHT: String(dimensions[1]),
    SELKIES_ENABLE_RESIZE: 'false', SELKIES_COMMAND_ENABLED: 'false',
  });
  console.log('Selkies: https://localhost:10000/ (certificate: ' + state + '/tls/selkies.crt)');
}

module.exports = { startSelkies };
