/**
 * @local/awk-webkit — Clash core lifecycle.
 *
 * `proxy.mode: 'clash'` gives AWK its own exit instead of borrowing a client's.
 * This module owns that process: it finds the core, starts it against the
 * configured YAML, waits until the mixed port answers, and hands back a disposer
 * that shuts it down again.
 *
 * Nothing here reaches the VPS. The config names servers that are already
 * deployed; starting a client against them changes no remote state. The core is
 * also started with its external controller bound to loopback only, so no
 * management surface is exposed.
 */

import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where this plugin's own files live. */
const HERE = dirname(fileURLToPath(import.meta.url));

/** Candidate filenames for a bundled core, in preference order. */
const BUNDLED_NAMES = ['mihomo.exe', 'mihomo', 'clash-meta.exe', 'clash-meta'];

/** Locations checked for a bundled core, nearest the plugin first. */
function bundledCandidates() {
  const out = [];
  for (const name of BUNDLED_NAMES) {
    out.push(join(HERE, '..', '..', 'native', 'mihomo', name));
    out.push(join(HERE, '..', 'vendor', 'mihomo', name));
    out.push(join(HERE, '..', '..', '..', 'native', 'mihomo', name));
  }
  return out;
}

/**
 * Resolve the Clash core binary.
 *
 * An explicit `binaryPath` wins; otherwise the bundled locations are searched.
 * Returning `undefined` rather than throwing lets the caller degrade to the
 * other proxy modes instead of failing the whole plugin load.
 */
export function findClashBinary(binaryPath) {
  const explicit = typeof binaryPath === 'string' ? binaryPath.trim() : '';
  if (explicit !== '') {
    try {
      return statSync(explicit).isFile() ? explicit : undefined;
    } catch {
      return undefined;
    }
  }
  for (const candidate of bundledCandidates()) {
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

/** True once `port` accepts a TCP connection. */
function portAnswers(port, timeoutMs) {
  return new Promise((resolvePort) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (up) => {
      socket.removeAllListeners();
      socket.destroy();
      resolvePort(up);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

/**
 * Start a Clash core against `configPath` and wait for its mixed port.
 *
 * Returns `undefined` when the core could not be started, so the caller can fall
 * back to a direct connection instead of failing the whole plugin.
 */
export async function startClashCore(opts) {
  const log = opts.log ?? {};
  const binary = findClashBinary(opts.binaryPath);
  if (binary === undefined) {
    log.warn?.(
      'awk-webkit: clash core not found; set proxy.clashBinaryPath or use mode=flclash',
    );
    return undefined;
  }

  let configPath = opts.configPath;
  if (configPath === '') {
    configPath = resolve(HERE, '..', '..', 'config', 'clash.yaml');
  }
  if (!existsSync(configPath)) {
    log.warn?.('awk-webkit: clash config not found at ' + configPath);
    return undefined;
  }

  const timeoutMs = opts.timeoutMs ?? 15_000;
  const child = spawn(binary, ['-f', configPath, '-d', dirname(configPath)], {
    stdio: ['ignore', 'ignore', 'ignore'],
    detached: false,
    windowsHide: true,
  });

  let exited = false;
  child.on('exit', () => {
    exited = true;
  });
  child.on('error', (error) => {
    exited = true;
    log.warn?.('awk-webkit: clash core failed to start: ' + String(error));
  });

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (exited) {
      log.warn?.('awk-webkit: clash core exited before serving; falling back to direct');
      return undefined;
    }
    if (await portAnswers(opts.port, 500)) {
      // The probe only proves that *something* answers on the port. When another
      // process already holds it, our core fails to bind and exits — usually
      // well inside a second — while the probe happily connected to the
      // incumbent. Re-check after a settle delay: a core that died never served,
      // and routing the plugin through a stranger's listener must not happen.
      await new Promise((r) => setTimeout(r, 500));
      if (exited) {
        log.warn?.(
          'awk-webkit: clash core exited right after the port answered (port ' +
            opts.port + ' is likely taken); falling back to direct',
        );
        return undefined;
      }
      log.info?.('awk-webkit: clash core up on 127.0.0.1:' + opts.port);
      break;
    }
    if (Date.now() > deadline) {
      child.kill();
      log.warn?.(
        'awk-webkit: clash core did not open port ' + opts.port + ' within ' + timeoutMs + 'ms',
      );
      return undefined;
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  let disposed = false;
  return {
    port: opts.port,
    binary,
    dispose: async () => {
      if (disposed) return;
      disposed = true;
      await new Promise((resolveKill) => {
        if (exited || child.pid === undefined) {
          resolveKill();
          return;
        }
        const done = () => {
          child.removeAllListeners();
          resolveKill();
        };
        child.once('exit', done);
        child.kill();
        setTimeout(() => {
          if (!exited) {
            try {
              child.kill('SIGKILL');
            } catch {
              /* already gone */
            }
          }
          done();
        }, 3000);
      });
    },
  };
}

/** Where a `clash` mode launch would look for a core, for diagnostics. */
export function describeClashSearchPath(binaryPath) {
  const explicit = typeof binaryPath === 'string' ? binaryPath.trim() : '';
  return explicit !== '' ? explicit : bundledCandidates().join(', ');
}
