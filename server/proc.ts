import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { missingEnvKeys } from './env.ts'
import { bindError, killTree, listenersOn, listeningPorts, portOpen, processTree, type Usage } from './system.ts'
import type { Level, LogLine, ServiceConfig, Status, TrafficEntry } from './types.ts'

const MAX_LINES = 5000
const READY_TIMEOUT = 120_000
const MAX_TRAFFIC = 300
const HOOK = path.join(import.meta.dirname, 'hook.cjs')

export const trafficSink: { url?: string; token?: string } = {}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
export const stripAnsi = (s: string) => s.replace(ANSI, '')

const STACK = /^\s+at\s|^\s+File ".+", line \d+|^\s*\^+\s*$/
const NO_ERRORS = /\b(0|no) (errors?|warnings?|problems?)\b/i
const ERROR = /\b(error|errors|err!|exception|fatal|panic|uncaught|unhandled|failed|traceback)\b|\b[A-Z]\w*(Error|Exception)\b|[✖✘⨯]/i
const WARN = /\b(warn|warning|deprecated)\b|⚠/i
const DEBUG = /\b(debug|verbose|trace)\b/i

export function levelOf(text: string): Level {
  const t = stripAnsi(text)
  if (STACK.test(t)) return 'error'
  if (NO_ERRORS.test(t)) return 'info'
  if (ERROR.test(t)) return 'error'
  if (WARN.test(t)) return 'warn'
  if (DEBUG.test(t)) return 'debug'
  return 'info'
}

const URL_PORT = /(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/
const WORD_PORT = /\b(?:listening|running|started|ready|serving)\b.*?\bport\s*:?\s*(\d{2,5})\b/i

export function portFrom(text: string): number | undefined {
  const plain = stripAnsi(text)
  const m = URL_PORT.exec(plain) ?? WORD_PORT.exec(plain)
  return m ? Number(m[1]) : undefined
}

type Stream = 'out' | 'err'

export class ServiceProcess extends EventEmitter {
  cfg: ServiceConfig
  root: string
  env: () => Record<string, string>
  child?: ChildProcess
  status: Status = 'idle'
  startedAt?: number
  exitCode?: number | null
  detectedPort?: number
  needsRestart = false
  conflict?: { port: number; pid?: number; command?: string }
  usage?: Usage
  crashes = 0
  overrides: string[] = []
  logs: LogLine[] = []
  traffic: TrafficEntry[] = []
  projectId = ''

  private seq = 0
  private trafficSeq = 0
  private launching = false
  private stopping = false
  private restarts = 0
  private confirmedAddress?: string
  private healthTimer?: NodeJS.Timeout
  private restartTimer?: NodeJS.Timeout
  private watchTimer?: NodeJS.Timeout
  private watchers: fs.FSWatcher[] = []
  private partial: Record<Stream, string> = { out: '', err: '' }
  private flushTimers: Partial<Record<Stream, NodeJS.Timeout>> = {}
  private waiters: { resolve: () => void; reject: (e: Error) => void }[] = []

  constructor(cfg: ServiceConfig, root: string, env: () => Record<string, string>) {
    super()
    this.cfg = cfg
    this.root = root
    this.env = env
  }

  get cwd() {
    return path.resolve(this.root, this.cfg.cwd || '.')
  }

  get port() {
    const h = this.cfg.health
    return this.cfg.port ?? (h?.type === 'tcp' ? h.port : undefined) ?? this.detectedPort
  }

  get running() {
    return !!this.child
  }

  snapshot() {
    return {
      id: this.cfg.id,
      status: this.status,
      pid: this.child?.pid,
      port: this.port,
      host: this.cfg.host || undefined,
      startedAt: this.child ? this.startedAt : undefined,
      exitCode: this.exitCode,
      crashes: this.crashes,
      needsRestart: this.needsRestart,
      conflict: this.conflict,
      missingEnv: this.missingEnv(),
      cwd: this.cwd,
      overrides: this.overrides,
    }
  }

  async start(): Promise<void> {
    if (this.child || this.launching) return
    this.launching = true
    try {
      clearTimeout(this.restartTimer)
      this.conflict = undefined
      this.exitCode = undefined
      this.detectedPort = undefined
      this.confirmedAddress = undefined
      this.needsRestart = false
      this.stopping = false
      this.setStatus('starting')

      const cwd = this.cwd
      if (!fs.existsSync(cwd)) return this.fail(`Directory not found: ${cwd}`)
      const { port, host } = this.cfg
      if (host && !net.isIP(host)) return this.fail(`Host must be an IP address such as 127.0.0.2, got "${host}"`)
      const bindCode = host ? await bindError(port ?? 0, host) : undefined
      if (bindCode === 'EADDRNOTAVAIL') {
        const hint = process.platform === 'darwin' ? `. Add it with: sudo ifconfig lo0 alias ${host}` : ''
        return this.fail(`Address ${host} is not set up on this machine${hint}`)
      }
      if (port && (host ? bindCode === 'EADDRINUSE' : await portOpen(port))) {
        const [owner] = listenersOn(await listeningPorts(), port, host)
        this.conflict = { port, pid: owner?.pid, command: owner?.command }
        return this.fail(`Port ${port} is already in use${host ? ` on ${host}` : ''}${owner ? ` by ${owner.command} (pid ${owner.pid})` : ''}`)
      }

      let env: Record<string, string>
      try {
        env = this.env()
      } catch (e) {
        return this.fail((e as Error).message)
      }
      const command = this.cfg.pre ? `${this.cfg.pre} && ${this.cfg.command}` : this.cfg.command
      this.traffic = []
      this.sys(`$ ${command}`)
      const missing = this.missingEnv()
      if (missing.length) this.sys(`Missing env vars from .env.example: ${missing.join(', ')}`, 'warn')
      const child = spawn(command, {
        cwd,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: this.hookEnv({ ...process.env, FORCE_COLOR: '1', ...(port ? { PORT: String(port) } : {}), ...(host ? { HOST: host } : {}), ...env }),
      })
      this.child = child
      this.startedAt = Date.now()
      this.pipe(child.stdout!, 'out')
      this.pipe(child.stderr!, 'err')
      child.on('error', (e) => this.sys(e.message, 'error'))
      child.on('exit', (code, signal) => this.onExit(child, code, signal))
      this.watch()
      this.emitStatus()
      this.healthLoop()
    } finally {
      this.launching = false
    }
  }

  stop(): Promise<void> {
    clearTimeout(this.restartTimer)
    const child = this.child
    if (!child?.pid) {
      if (this.status === 'starting' || this.restartTimer) this.setStatus('stopped')
      return Promise.resolve()
    }
    this.stopping = true
    this.setStatus('stopping')
    return new Promise((resolve) => {
      const force = setTimeout(() => {
        this.sys('Did not exit after 5s, sending SIGKILL', 'warn')
        killTree(child.pid!, 'SIGKILL')
      }, 5000)
      child.once('exit', () => {
        clearTimeout(force)
        resolve()
      })
      killTree(child.pid!, 'SIGTERM')
    })
  }

  async restart() {
    await this.stop()
    await this.start()
  }

  ready(): Promise<void> {
    if (this.status === 'running' || this.status === 'unhealthy') return Promise.resolve()
    if (!this.child && !this.launching) return Promise.reject(new Error(`${this.cfg.name} is not running`))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.cfg.name} was not ready after ${READY_TIMEOUT / 1000}s`)), READY_TIMEOUT)
      this.waiters.push({
        resolve: () => (clearTimeout(timer), resolve()),
        reject: (e) => (clearTimeout(timer), reject(e)),
      })
    })
  }

  missingEnv() {
    try {
      return missingEnvKeys(this.cwd, this.env())
    } catch {
      return []
    }
  }

  markRestart() {
    if (!this.child || this.needsRestart) return
    this.needsRestart = true
    this.emitStatus()
  }

  clearLogs() {
    this.logs = []
  }

  addTraffic(entries: Omit<TrafficEntry, 'seq'>[]) {
    const added = entries.map((e) => ({ ...e, seq: ++this.trafficSeq }))
    this.traffic = [...this.traffic, ...added].slice(-MAX_TRAFFIC)
    this.emit('traffic', added)
  }

  private hookEnv(env: NodeJS.ProcessEnv) {
    const { url, token } = trafficSink
    if (!url || !token || !fs.existsSync(HOOK)) return env
    return {
      ...env,
      NODE_OPTIONS: [env.NODE_OPTIONS, `--require ${JSON.stringify(HOOK.replace(/\\/g, '/'))}`].filter(Boolean).join(' '),
      RUNCRAFT_TRAFFIC: `${url}/api/p/${this.projectId}/s/${encodeURIComponent(this.cfg.id)}/traffic`,
      RUNCRAFT_TOKEN: token,
    }
  }

  sys(text: string, lvl: Level = 'info') {
    this.add('sys', text, lvl)
  }

  private fail(message: string) {
    this.sys(message, 'error')
    this.setStatus('crashed')
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null) {
    if (this.child !== child) return
    this.flush('out')
    this.flush('err')
    clearTimeout(this.healthTimer)
    this.unwatch()
    this.child = undefined
    this.exitCode = code
    this.usage = undefined
    // Reap anything the shell left behind so it can't keep holding the port.
    if (process.platform !== 'win32') killTree(child.pid!, 'SIGTERM')

    if (this.stopping) {
      this.sys('Stopped')
      return this.setStatus('stopped')
    }
    if (Date.now() - (this.startedAt ?? 0) > 30_000) this.restarts = 0
    if (code !== 0) this.crashes++
    this.sys(signal ? `Killed by ${signal}` : `Exited with code ${code}`, code === 0 ? 'info' : 'error')
    this.setStatus(code === 0 ? 'stopped' : 'crashed')
    if (this.cfg.autoRestart && code !== 0) {
      const delay = Math.min(30_000, 1000 * 2 ** this.restarts++)
      this.sys(`Restarting in ${delay / 1000}s`, 'warn')
      this.restartTimer = setTimeout(() => {
        this.restartTimer = undefined
        this.start()
      }, delay)
    }
  }

  private async probe(): Promise<boolean | null> {
    const h = this.cfg.health
    if (h?.type === 'none') return null
    if (h?.type === 'http' && h.url) {
      return fetch(h.url, { signal: AbortSignal.timeout(2000) }).then(
        (r) => r.status < 500,
        () => false,
      )
    }
    if (!this.port) return null
    return this.cfg.host ? this.listeningOn(this.cfg.host, this.port) : portOpen(this.port)
  }

  // Another process's wildcard listener also accepts connections to this host, so check who is listening.
  private async listeningOn(host: string, port: number) {
    const child = this.child!
    const address = `${host}:${port}`
    if (!(await portOpen(port, host))) {
      this.confirmedAddress = undefined
      return false
    }
    if (this.confirmedAddress === address) return true
    const [ports, tree] = await Promise.all([listeningPorts(), processTree(child.pid!)])
    // Runcraft itself listens on a port, so an empty list means no tool is available to read it.
    if (!ports.length) return true
    const own = listenersOn(ports, port, host).some((p) => tree.has(p.pid))
    if (own && this.child === child) this.confirmedAddress = address
    return own
  }

  private async healthLoop() {
    const child = this.child
    if (!child) return
    const ok = await this.probe()
    if (this.child !== child || this.stopping) return
    const graceOver = Date.now() - (this.startedAt ?? 0) > 1500
    if (ok === true || (ok === null && graceOver)) {
      if (this.status !== 'running') this.setStatus('running')
    } else if (ok === false && this.status === 'running') {
      this.setStatus('unhealthy')
    }
    this.healthTimer = setTimeout(() => this.healthLoop(), this.status === 'starting' ? 700 : 4000)
  }

  private watch() {
    for (const rel of this.cfg.watch ?? []) {
      try {
        const w = fs.watch(path.resolve(this.cwd, rel), { recursive: true }, (_, file) => {
          if (file && /(^|[/\\])(node_modules|\.git|dist|\.next)([/\\]|$)/.test(String(file))) return
          clearTimeout(this.watchTimer)
          this.watchTimer = setTimeout(() => {
            this.sys(`Change detected in ${file}, restarting`)
            this.restart()
          }, 300)
        })
        this.watchers.push(w)
      } catch (e) {
        this.sys(`Cannot watch ${rel}: ${(e as Error).message}`, 'warn')
      }
    }
  }

  private unwatch() {
    clearTimeout(this.watchTimer)
    for (const w of this.watchers) w.close()
    this.watchers = []
  }

  private pipe(stream: Readable, s: Stream) {
    stream.setEncoding('utf8')
    stream.on('data', (chunk: string) => {
      const parts = (this.partial[s] + chunk).split(/\r?\n/)
      this.partial[s] = parts.pop()!
      for (const p of parts) this.line(s, p)
      clearTimeout(this.flushTimers[s])
      if (this.partial[s]) this.flushTimers[s] = setTimeout(() => this.flush(s), 200)
    })
  }

  private flush(s: Stream) {
    clearTimeout(this.flushTimers[s])
    if (!this.partial[s]) return
    this.line(s, this.partial[s])
    this.partial[s] = ''
  }

  private line(s: Stream, raw: string) {
    // Keep only the final frame of \r-redrawn progress lines and drop clear-screen codes.
    const text = (raw.includes('\r') ? (raw.split('\r').filter(Boolean).at(-1) ?? '') : raw).replace(/\x1b\[[0-9;]*[HJ]|\x1bc/g, '')
    const blank = !stripAnsi(text).trim()
    if (blank && (!this.logs.length || !stripAnsi(this.logs.at(-1)!.text).trim())) return
    this.add(s, text, levelOf(text))
    if (!this.detectedPort && !this.cfg.port) {
      const port = portFrom(text)
      if (port) {
        this.detectedPort = port
        this.emitStatus()
      }
    }
  }

  private add(s: LogLine['s'], text: string, lvl: Level) {
    const line: LogLine = { seq: ++this.seq, t: Date.now(), s, text, lvl }
    this.logs.push(line)
    if (this.logs.length > MAX_LINES) this.logs = this.logs.slice(-(MAX_LINES - 500))
    this.emit('log', line)
  }

  private setStatus(status: Status) {
    this.status = status
    if (status === 'running') {
      for (const w of this.waiters.splice(0)) w.resolve()
    } else if (status === 'stopped' || status === 'crashed') {
      for (const w of this.waiters.splice(0)) w.reject(new Error(`${this.cfg.name} ${status}`))
    }
    this.emitStatus()
  }

  emitStatus() {
    this.emit('status', this.snapshot())
  }
}
