// e2e helper — start the local signaling relay (tools/signal) and wait
// until it is accepting connections (m6-webrtc).

import { spawn, type ChildProcess } from 'node:child_process'

export function startRelay(port: number, env: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['tools/signal/index.mjs', String(port)], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('relay did not start')), 5000)
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('signaling relay on')) {
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`relay exited early (code ${code})`))
    })
  })
}
