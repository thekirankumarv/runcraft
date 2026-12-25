import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { updateEnvText } from './env.ts'
import { levelOf, portFrom, ServiceProcess } from './proc.ts'
import { Project, topoSort } from './project.ts'
import { bindError, groupPorts, listenersOn, matchService, parseLsof, parseNetstat, parsePs, parseSs } from './system.ts'
import type { ServiceConfig, TrafficEntry } from './types.ts'

const alive = (pattern: string) => {
  try {
    return execFileSync('pgrep', ['-f', pattern]).toString().trim() !== ''
  } catch {
    return false
  }
}

test('stop kills the whole process tree', { skip: process.platform === 'win32' }, async () => {
  const marker = `sleep 31${Math.floor(Math.random() * 1000)}`
  const proc = new ServiceProcess({ id: 't', name: 't', cwd: '.', command: `${marker} & ${marker} & wait` }, os.tmpdir(), () => ({}))
  await proc.start()
  await new Promise((r) => setTimeout(r, 300))
  assert.ok(alive(marker), 'children should be running')
  await proc.stop()
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(alive(marker), false, 'no orphaned children after stop')
  assert.equal(proc.status, 'stopped')
})

test('crash is reported with exit code', async () => {
  const proc = new ServiceProcess({ id: 't', name: 't', cwd: '.', command: `node -e "console.error('boom'); process.exit(3)"` }, os.tmpdir(), () => ({}))
  await proc.start()
  await new Promise((r) => proc.on('status', (s) => s.status === 'crashed' && r(null)))
  assert.equal(proc.exitCode, 3)
  assert.ok(proc.logs.some((l) => l.text === 'boom'))
})

test('env update keeps comments and only rewrites changed keys', () => {
  const before = '# db\nDB_URL=postgres://x\n\nexport TOKEN="a b" # secret\nDROP=1\n'
  const after = updateEnvText(before, { DB_URL: 'postgres://x', TOKEN: 'a b c', NEW: 'has space' })
  assert.equal(after, '# db\nDB_URL=postgres://x\n\nTOKEN="a b c"\nNEW="has space"\n')
})

test('topoSort orders deps first and rejects cycles', () => {
  assert.deepEqual(topoSort([{ id: 'web', dependsOn: ['api'] }, { id: 'api', dependsOn: ['db'] }, { id: 'db' }]), ['db', 'api', 'web'])
  assert.throws(
    () =>
      topoSort([
        { id: 'a', dependsOn: ['b'] },
        { id: 'b', dependsOn: ['a'] },
      ]),
    /cycle/,
  )
})

test('log levels and port detection', () => {
  assert.equal(levelOf('TypeError: x is undefined'), 'error')
  assert.equal(levelOf('    at foo (/app/src/a.ts:3:7)'), 'error')
  assert.equal(levelOf('Found 0 errors. Watching for file changes.'), 'info')
  assert.equal(levelOf('\x1b[33mwarn\x1b[0m - deprecated option'), 'warn')
  assert.equal(portFrom('  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m'), 5173)
  assert.equal(portFrom('Server listening on port 4000'), 4000)
  assert.equal(portFrom('ready on http://127.0.0.2:3000/'), 3000)
})

test('port listings parse on every platform', () => {
  assert.deepEqual(parseLsof('p812\ncnode\nn*:3000\nn[::1]:3000\np90\ncpostgres\nn127.0.0.1:5432\n'), [
    { address: '*', port: 3000, pid: 812, command: 'node' },
    { address: '[::1]', port: 3000, pid: 812, command: 'node' },
    { address: '127.0.0.1', port: 5432, pid: 90, command: 'postgres' },
  ])
  assert.deepEqual(parseSs('LISTEN 0      511          0.0.0.0:3000      0.0.0.0:*    users:(("node",pid=1234,fd=21))\nLISTEN 0 128 [::]:22 [::]:*\n'), [
    { address: '0.0.0.0', port: 3000, pid: 1234, command: 'node' },
    { address: '[::]', port: 22, pid: 0, command: '' },
  ])
  const netstat = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4120',
    '  TCP    127.0.0.1:52100        127.0.0.1:3000         ESTABLISHED     900',
    '  TCP    [::]:5173              [::]:0                 ABHÖREN         77',
    '  UDP    0.0.0.0:5353           *:*                                    1',
  ].join('\r\n')
  assert.deepEqual(parseNetstat(netstat, '"node.exe","4120","Console","1","52,000 K"\r\n'), [
    { address: '0.0.0.0', port: 3000, pid: 4120, command: 'node.exe' },
    { address: '[::]', port: 5173, pid: 77, command: '' },
  ])
  assert.deepEqual(parsePs('  10     1   2.5  2048\n  11    10   0.0   512\n'), [
    { pid: 10, ppid: 1, cpu: 2.5, mem: 2048 * 1024 },
    { pid: 11, ppid: 10, cpu: 0, mem: 512 * 1024 },
  ])
})

test('traffic hook reports requests without breaking late body reads', async () => {
  const received: TrafficEntry[] = []
  const sink = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      assert.equal(req.headers['x-runcraft-token'], 'tok')
      received.push(...JSON.parse(raw))
      res.end('{}')
    })
  })
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', r))
  const sinkPort = (sink.address() as { port: number }).port
  const app = `require('http').createServer((req, res) => setTimeout(() => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ echo: JSON.parse(b) })) }) }, 30)).listen(0, function () { console.log(this.address().port) })`
  const child = spawn(process.execPath, ['--require', path.join(import.meta.dirname, 'hook.cjs'), '-e', app], {
    env: { ...process.env, RUNCRAFT_TRAFFIC: `http://127.0.0.1:${sinkPort}/`, RUNCRAFT_TOKEN: 'tok' },
  })
  try {
    const port = await new Promise<number>((r) => child.stdout.once('data', (d) => r(Number(String(d).trim()))))
    const res = await fetch(`http://127.0.0.1:${port}/users?x=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"Ada"}' })
    assert.deepEqual(await res.json(), { echo: { name: 'Ada' } })
    for (let i = 0; i < 40 && !received.length; i++) await new Promise((r) => setTimeout(r, 50))
    const [e] = received
    assert.equal(e.method, 'POST')
    assert.equal(e.url, '/users?x=1')
    assert.equal(e.status, 201)
    assert.equal(e.req.body, '{"name":"Ada"}')
    assert.equal(e.res.body, '{"echo":{"name":"Ada"}}')
    assert.equal(e.resHeaders['content-type'], 'application/json')
  } finally {
    child.kill()
    sink.close()
  }
})

const listen = (port: number, host?: string) =>
  new Promise<net.Server>((resolve, reject) => {
    const server = net.createServer((s) => s.destroy())
    server.once('error', reject)
    server.listen({ port, host }, () => resolve(server))
  })
const close = (server: net.Server) => new Promise((r) => server.close(r))
const portOf = (server: net.Server) => (server.address() as net.AddressInfo).port
const freePort = async () => {
  const server = await listen(0)
  const port = portOf(server)
  await close(server)
  return port
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await sleep(100)
  }
  assert.fail(`Timed out waiting for ${what}`)
}
const service = (cfg: Partial<ServiceConfig>, env = {}) =>
  new ServiceProcess({ id: 't', name: 't', cwd: '.', command: 'node -e "setInterval(() => {}, 1000)"', ...cfg }, os.tmpdir(), () => env)
const texts = (proc: ServiceProcess) => proc.logs.map((l) => l.text).join('\n')

test('a service on its own host starts next to a wildcard listener on the same port', async (t) => {
  const other = await listen(0, '0.0.0.0')
  const port = portOf(other)
  if (await bindError(port, '127.0.0.1')) {
    await close(other)
    return t.skip('this OS does not allow a specific address next to a wildcard one')
  }
  const command = `node -e "setTimeout(() => require('net').createServer().listen(process.env.PORT, process.env.HOST, () => console.log('bound')), 1500)"`
  const proc = service({ command, port, host: '127.0.0.1' })
  let early = false
  proc.on('status', (s) => (early ||= s.status === 'running' && !texts(proc).includes('bound')))
  try {
    await proc.start()
    assert.equal(proc.conflict, undefined)
    await until(() => proc.status === 'running', 'the service to run')
    assert.equal(early, false, 'not running before it listens')
    assert.equal(proc.snapshot().host, '127.0.0.1')
  } finally {
    await proc.stop()
    await close(other)
  }
})

test('a taken host and port is a conflict with the right pid', async () => {
  const other = await listen(0, '127.0.0.1')
  const port = portOf(other)
  try {
    const proc = service({ port, host: '127.0.0.1' })
    await proc.start()
    assert.equal(proc.status, 'crashed')
    assert.equal(proc.conflict?.port, port)
    assert.equal(proc.conflict?.pid, process.pid)
  } finally {
    await close(other)
  }
})

test('a host missing from this machine fails with a clear error', async () => {
  const proc = service({ port: await freePort(), host: '192.0.2.1' })
  await proc.start()
  assert.equal(proc.status, 'crashed')
  assert.equal(proc.conflict, undefined)
  assert.match(texts(proc), /192\.0\.2\.1 is not set up on this machine/)
  if (process.platform === 'darwin') assert.match(texts(proc), /sudo ifconfig lo0 alias 192\.0\.2\.1/)

  const named = service({ host: 'my-host' })
  await named.start()
  assert.match(texts(named), /must be an IP address/)
})

test('health with a host ignores a wildcard listener of another process', async () => {
  const port = await freePort()
  const health = { type: 'tcp', port } as const
  const withHost = service({ health, host: '127.0.0.1' })
  const without = service({ health })
  const other = await listen(port)
  try {
    await Promise.all([withHost.start(), without.start()])
    await until(() => without.status === 'running', 'the service without a host to run')
    await sleep(3000)
    assert.equal(withHost.status, 'starting')
  } finally {
    await Promise.all([withHost.stop(), without.stop()])
    await close(other)
  }
})

test('without a host, any listener on localhost is a conflict and HOST is not set', async () => {
  const other = await listen(0)
  const port = portOf(other)
  const busy = service({ port })
  await busy.start()
  await close(other)
  assert.equal(busy.conflict?.pid, process.pid)
  assert.match(texts(busy), new RegExp(`Port ${port} is already in use by `))
  assert.doesNotMatch(texts(busy), / on /)

  const inherited = process.env.HOST
  delete process.env.HOST
  const command = `node -e "console.log('host=' + process.env.HOST)"`
  try {
    const procs = [service({ command }), service({ command, host: '127.0.0.1' }), service({ command, host: '127.0.0.1' }, { HOST: 'custom' })]
    for (const p of procs) await p.start()
    await until(() => procs.every((p) => p.status === 'stopped'), 'the commands to exit')
    assert.deepEqual(
      procs.map((p) => /host=.*/.exec(p.logs.filter((l) => l.s === 'out').at(-1)!.text)![0]),
      ['host=undefined', 'host=127.0.0.1', 'host=custom'],
    )
  } finally {
    if (inherited !== undefined) process.env.HOST = inherited
  }
})

test('listeners are matched by address and port', () => {
  const ports = groupPorts(
    parseLsof('p1\ncwild\nn*:3000\nn*:3000\np2\nctwo\nn127.0.0.2:3000\nn[::1]:3000\np3\ncthree\nn127.0.0.3:3000\np4\ncssh\nn127.0.0.3:22\n'),
  )
  const pids = (port: number, host?: string) => listenersOn(ports, port, host).map((p) => p.pid)
  assert.deepEqual(ports.find((p) => p.pid === 2)?.addresses, ['127.0.0.2', '[::1]'])
  assert.deepEqual(ports.find((p) => p.pid === 1)?.addresses, ['*'])
  assert.deepEqual(pids(3000, '127.0.0.3'), [3])
  assert.deepEqual(pids(3000, '::1'), [2])
  assert.deepEqual(pids(3000, '127.0.0.4'), [1])
  assert.deepEqual(pids(22, '127.0.0.2'), [])
  assert.deepEqual(pids(3000), [1, 2])

  const services = [
    { port: 3000, name: 'main' },
    { port: 3000, host: '127.0.0.2', name: 'copy' },
  ]
  const owner = (pid: number) =>
    matchService(
      ports.find((p) => p.pid === pid)!,
      services,
    )?.name
  assert.equal(owner(1), 'main')
  assert.equal(owner(2), 'copy')
  assert.equal(owner(3), undefined)
})

test('a local host override applies and marks a running service for restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runcraft-'))
  fs.writeFileSync(path.join(root, 'runcraft.json'), JSON.stringify({ services: [{ id: 'a', command: 'node -e "setInterval(() => {}, 1000)"' }] }))
  const project = new Project(root, () => {})
  const proc = project.procs.get('a')!
  try {
    await proc.start()
    project.saveLocal({ services: { a: { host: '127.0.0.1' } } })
    assert.equal(proc.snapshot().host, '127.0.0.1')
    assert.equal(proc.needsRestart, true)
  } finally {
    await proc.stop()
    project.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('missing variables are saved to .env when a service has no env file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runcraft-'))
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')
  fs.writeFileSync(path.join(root, 'runcraft.json'), JSON.stringify({ services: [{ id: 'a', command: 'x', env: { INLINE: '1' } }] }))
  fs.writeFileSync(path.join(root, '.env.example'), 'KEPT=\nAPI_TOKEN=\n')
  fs.writeFileSync(path.join(root, '.env'), '# mine\nKEPT=yes\n')
  const messages: Record<string, unknown>[] = []
  const project = new Project(root, (m) => messages.push(m))
  const cfg = () => project.procs.get('a')!.cfg
  try {
    project.saveEnv(cfg(), { INLINE: '1', OTHER: '2' })
    assert.deepEqual(project.config.services[0].env, { INLINE: '1', OTHER: '2' })
    assert.equal(project.config.services[0].envFile, undefined)
    assert.equal(messages.find((m) => m.type === 'config')?.from, undefined, 'every client gets the new config')

    project.saveEnv(cfg(), { INLINE: '1', OTHER: '2', KEPT: '', API_TOKEN: 'secret' })
    assert.equal(read('.env'), '# mine\nKEPT=yes\nAPI_TOKEN=secret\n')
    assert.doesNotMatch(read('runcraft.json'), /secret/)
    assert.equal(cfg().envFile, '.env')
    assert.deepEqual(cfg().env, { INLINE: '1', OTHER: '2' })
    assert.deepEqual(project.procs.get('a')!.missingEnv(), [])
  } finally {
    project.close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
