'use strict';
// Runs the native Bluetooth helper (native/ble-scan.swift) and reports the
// phone's caBLE adverts. Electron has no passive BLE scanning, hence the
// helper. See the header of ble-scan.swift for its line protocol.
//
// macOS privacy (TCC) attributes Bluetooth use to the "responsible" app: the
// packaged Workstation.app (whose Info.plist has the usage string) or, under
// `npm start`, usually the terminal it was started from. If macOS kills the
// helper or says "unauthorized" that way, we retry once with --disclaim, which
// makes the helper ask for Bluetooth access in its own name.
const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { app } = require('electron');

const log = (...args) => console.log('[hybrid]', ...args);

function helperPath() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'ble-scan');
  return path.join(__dirname, '..', '..', '..', 'native', 'build', 'ble-scan');
}

let preferDisclaim = false; // remembered for this run once plain mode failed

// Starts scanning. Callbacks:
//   onAdvert(Buffer)          20-byte service data under 0xFFF9 / 0xFDE2
//   onState(state)            'poweredOn' | 'poweredOff' | 'unauthorized' | 'unsupported' | ...
//   onFail(reason)            'missing' | 'blocked' | 'crashed' (scanning has stopped)
// Returns { stop() }.
function scan({ onAdvert, onState, onFail }) {
  const bin = helperPath();
  if (!fs.existsSync(bin)) {
    log(`Bluetooth helper not found at ${bin} (run "npm run build:ble")`);
    setImmediate(() => onFail('missing'));
    return { stop() {} };
  }

  let child = null;
  let stopped = false;
  let retried = false;

  const run = (disclaim) => {
    let lastState = null;
    let buffer = '';
    log(`Bluetooth helper starting${disclaim ? ' (own privacy identity)' : ''}`);
    const proc = spawn(bin, disclaim ? ['--disclaim'] : [], { stdio: ['pipe', 'pipe', 'pipe'] });
    child = proc;
    const retry = (why) => {
      if (disclaim || retried || stopped) return false;
      retried = true;
      log(`Bluetooth helper ${why}; retrying with its own privacy identity`);
      proc.removeAllListeners('exit');
      try {
        proc.kill('SIGTERM');
      } catch {}
      preferDisclaim = true;
      run(true);
      return true;
    };
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        const [kind, a, b] = line.split(' ');
        if (kind === 'state') {
          if (a !== lastState) log(`Bluetooth state: ${a}`);
          lastState = a;
          if (a === 'unauthorized' && retry('was refused Bluetooth access')) return;
          onState(a);
        } else if (kind === 'auth') {
          log(`Bluetooth authorization: ${a}`);
        } else if (kind === 'advert' && /^[0-9a-f]+$/.test(b || '')) {
          onAdvert(Buffer.from(b, 'hex'));
        }
      }
    });
    proc.stderr.on('data', () => {});
    proc.on('error', (err) => {
      log(`Bluetooth helper failed to start: ${err.message}`);
      if (!stopped) onFail('crashed');
    });
    proc.on('exit', (code, signal) => {
      if (stopped) return;
      log(`Bluetooth helper exited (code ${code}, signal ${signal})`);
      // A privacy kill arrives as a signal (SIGABRT/SIGKILL) before any
      // usable state is reported.
      const blocked = signal && lastState !== 'poweredOn';
      if (blocked && retry(`was stopped by macOS (${signal})`)) return;
      onFail(blocked || lastState === 'unauthorized' ? 'blocked' : 'crashed');
    });
  };

  run(preferDisclaim);
  return {
    stop() {
      stopped = true;
      if (!child) return;
      try {
        child.stdin.end();
        child.kill('SIGTERM');
      } catch {}
    },
  };
}

module.exports = { scan, helperPath };
