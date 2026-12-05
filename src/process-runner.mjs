import { spawn } from 'node:child_process';

export function runStreaming(file, args, { encoding = 'utf8', timeout = 600_000, signal, maxBuffer = 2 * 1024 * 1024, env = process.env, onStdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const finish = (callback) => { if (settled) return; settled = true; clearTimeout(timer); callback(); };
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeout);
    timer.unref?.();
    child.stdout.setEncoding(encoding);
    child.stderr.setEncoding(encoding);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (Buffer.byteLength(stdout) > maxBuffer) return child.kill('SIGTERM');
      onStdout?.(String(chunk));
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(() => reject(error)));
    child.on('close', (code, terminatedBy) => finish(() => {
      if (code === 0) resolve({ stdout, stderr });
      // An agent that exits with an error usually printed why (Hermes prints login failures on stdout), so the tail travels with the error.
      else reject(Object.assign(new Error(timedOut ? 'Agent response timed out' : stderr.trim() || `Agent exited with code ${code}`), { code: timedOut ? 'AGENT_TIMEOUT' : terminatedBy ? 'AGENT_TERMINATED' : 'AGENT_EXIT_FAILED', retryable: !timedOut, ...(timedOut ? {} : { output: `${stderr}\n${stdout}`.trim().slice(-4000) }) }));
    }));
  });
}
