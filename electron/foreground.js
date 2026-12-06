const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

let child = null;
let ready = false;
let stopping = false;
let nextId = 0;
const queue = [];
const handlers = new Map();
const earlyWrites = [];

function start(scriptPath) {
  if (child || stopping) {
    return;
  }
  if (!fs.existsSync(scriptPath)) {
    console.error(`Focused-app probe script not found: ${scriptPath}`);
    return;
  }

  const probe = spawn(
    'powershell.exe',
    ['-NoProfile', '-NoLogo', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  child = probe;
  probe.stdout.setEncoding('utf8');
  probe.stdin.on('error', () => {});
  probe.stderr.on('data', (chunk) => {
    const text = chunk.toString().trim();
    if (text) {
      console.error(`Focused-app probe: ${text}`);
    }
  });

  const lines = readline.createInterface({ input: probe.stdout });
  lines.on('line', (line) => {
    const trimmed = line.replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      return;
    }
    if (trimmed === 'ready') {
      ready = true;
      const pendingWrites = earlyWrites.splice(0);
      for (const pendingWrite of pendingWrites) {
        probe.stdin.write(pendingWrite);
      }
      return;
    }

    const id = queue.shift();
    const handler = handlers.get(id);
    handlers.delete(id);
    if (!handler) {
      return;
    }
    handler(parseFocusedApp(trimmed));
  });

  probe.on('exit', () => {
    if (child === probe) {
      child = null;
      ready = false;
    }
    failPending();
  });

  probe.on('error', (error) => {
    console.error(`Failed to start focused-app probe: ${error.message}`);
    if (child === probe) {
      child = null;
      ready = false;
    }
    failPending();
  });
}

function stop() {
  stopping = true;
  ready = false;
  if (!child) {
    failPending();
    return;
  }
  const probe = child;
  child = null;
  probe.kill();
  failPending();
}

function queryFocusedApp(timeoutMs = 20000) {
  if (!child) {
    return Promise.resolve(null);
  }

  const id = ++nextId;
  queue.push(id);
  writeLine('query\n');

  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      handlers.delete(id);
      resolve(null);
    }, timeoutMs);

    handlers.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

function writeLine(line) {
  if (!child) {
    return;
  }
  if (!ready) {
    earlyWrites.push(line);
    return;
  }
  child.stdin.write(line);
}

function parseFocusedApp(line) {
  try {
    const parsed = JSON.parse(line);
    const title = typeof parsed.title === 'string' ? parsed.title : '';
    const exe = typeof parsed.exe === 'string' ? parsed.exe : '';
    if (!title && !exe) {
      return null;
    }
    return { title, exe };
  } catch {
    return null;
  }
}

function failPending() {
  queue.length = 0;
  earlyWrites.length = 0;
  for (const handler of handlers.values()) {
    handler(null);
  }
  handlers.clear();
}

module.exports = {
  start,
  stop,
  queryFocusedApp,
};
