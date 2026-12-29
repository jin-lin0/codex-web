import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomInt, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { BlockList } from 'node:net'
import { networkInterfaces } from 'node:os'
import { check, publicError, WebError } from './validation.js'
import { pageHeaders, servePage } from './web.js'

const privateNetworks = new BlockList()
privateNetworks.addSubnet('10.0.0.0', 8)
privateNetworks.addSubnet('172.16.0.0', 12)
privateNetworks.addSubnet('192.168.0.0', 16)

export function phoneNetwork(ip, interfaces = networkInterfaces()) {
  const choices = []
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!ip && !/^(en\w+|eth\d+|wl\w+)$/.test(name)) continue
    for (const {family, internal, address, cidr} of entries) {
      if (internal || family !== 'IPv4' || !privateNetworks.check(address) || !cidr) continue
      if (ip && address !== ip) continue
      const prefix = Number(cidr.split('/')[1])
      const minPrefix = address.startsWith('10.') ? 8 : address.startsWith('172.') ? 12 : 16
      if (prefix >= minPrefix && prefix <= 30) choices.push({address, prefix})
    }
  }
  check(choices.length, '未找到可用的局域网地址，请检查 Wi-Fi 或指定 LAN_IP。')
  check(choices.length === 1, '有多个局域网地址，请用 LAN_IP 指定其中一个：' + choices.map(c=>c.address).join('、'))
  return choices[0]
}

// Give OpenSSL the ephemeral key over stdin. Never install a CA or save a private key.
function certificate(address) {
  const {privateKey} = generateKeyPairSync('ec', {namedCurve:'prime256v1'})
  const key = privateKey.export({format:'pem',type:'pkcs8'})
  try {
    const mac = process.platform === 'darwin'
    const cert = execFileSync(mac ? '/usr/bin/openssl' : 'openssl', [
      'req', '-new', '-x509', '-key', mac ? '/dev/stdin' : '-', '-days', '2', '-sha256',
      '-subj', '/CN=Codex Web', '-addext', 'subjectAltName=IP:' + address,
      '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth'
    ], {input:key, stdio:'pipe', timeout:5000})
    return {cert, key}
  } catch {
    throw new WebError('无法生成本次访问的 HTTPS 证书，请检查 OpenSSL 是否支持 req -addext。')
  }
}

async function desktopToken(origin) {
  const page = await fetch(origin, {redirect:'error', signal:AbortSignal.timeout(4000)})
  if (page.ok && page.headers.get('content-type')?.startsWith('text/html')) {
    return (await page.text()).match(/name="desk-token" content="([a-f0-9-]{36})"/)?.[1]
  }
  await page.body?.cancel()
}

// Only forward JSON API calls to the original loopback service. Keep its token,
// cookies and all transport headers separate from the phone's session.
function forward(req, res, origin, token) {
  const local = request(origin + req.url, {
    method:'POST', headers:{origin, 'X-Desk-Token':token, 'Content-Type':'application/json'}
  }, reply => {
    res.writeHead(reply.statusCode, {'Content-Type':reply.headers['content-type'] || 'application/json'})
    reply.on('error', () => res.destroy())
    reply.pipe(res)
  })
  local.on('error', () => {
    if (res.destroyed) return
    if (res.headersSent) return res.destroy()
    res.writeHead(502, {'Content-Type':'application/json; charset=utf-8'})
    res.end(JSON.stringify({error:'电脑上的 Codex Web 已断开。'}))
  })
  res.on('close', () => local.destroy())
  req.on('error', () => local.destroy())
  req.pipe(local)
}

const pairTime = 5 * 60 * 1000
const sessionTime = 24 * 60 * 60 * 1000
const cookieName = '__Host-codex-phone'

export async function startPhone({localPort, network, port = localPort}) {
  const {address, prefix} = network
  const subnet = new BlockList()
  subnet.addSubnet(address, prefix)
  const desktop = 'http://127.0.0.1:' + localPort
  const desktopKey = await desktopToken(desktop).catch(()=>null)
  check(desktopKey, '请先启动电脑上的 Codex Web，确认可以打开 ' + desktop + '。')
  const pairing = await readFile(new URL('../public/phone.html', import.meta.url), 'utf8')
  const style = await readFile(new URL('../public/phone.css', import.meta.url))
  const tls = certificate(address)
  const code = String(randomInt(100000000)).padStart(8,'0')
  const token = randomUUID()
  let attempts = 5, cookie, deadline = Date.now() + pairTime
  let url, timer, heartbeat, closing

  function form(res, message = '', status = 200) {
    res.writeHead(status, {'Content-Type':'text/html; charset=utf-8'})
    res.end(pairing.replace('__ERROR__',message))
  }

  async function pair(req, res) {
    check(req.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded', '需要配对码。', 415)
    let body = ''
    for await (const chunk of req) {
      check(body.length + chunk.length <= 64, '无效的配对请求。', 413)
      body += chunk.toString('ascii')
    }
    // Check after reading so concurrent attempts cannot redeem the same code.
    if (closing || cookie || !attempts || Date.now() >= deadline) return form(res,'配对已结束，请在电脑上重新开启手机访问。',403)
    if (body !== 'code=' + code) {
      attempts--
      return form(res, attempts ? '配对码不正确，还可尝试 ' + attempts + ' 次。' : '尝试次数已用完，请重新开启手机访问。',403)
    }
    cookie = cookieName + '=' + randomBytes(32).toString('hex')
    deadline = Date.now() + sessionTime
    clearTimeout(timer)
    timer = setTimeout(close,sessionTime)
    res.writeHead(303, {Location:'/', 'Set-Cookie':cookie + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + sessionTime/1000})
    res.end()
  }

  const server = createServer({...tls, requestTimeout:30000}, async (req,res) => {
    const paired = cookie && req.headers.cookie?.split(/;\s*/).includes(cookie)
    pageHeaders(res, !paired)
    try {
      check(req.headers.host === url.host, '不允许访问此地址。', 403)
      check(!req.headers['sec-fetch-site'] || ['same-origin','none'].includes(req.headers['sec-fetch-site']), '不允许跨站访问。', 403)
      check(!closing && Date.now() < deadline, '访问已过期，请重新开启手机访问。', 403)
      if (req.method === 'GET') {
        if (req.url === '/phone.css') return res.writeHead(200, {'Content-Type':'text/css; charset=utf-8'}).end(style)
        if (!paired && req.url === '/') return form(res, cookie ? '已有设备配对，请在电脑上重新开启手机访问以更换设备。' : '')
        check(paired || req.url === '/icon.svg', '请先配对。', 401)
        return await servePage(req,res,token)
      }
      check(req.method === 'POST' && req.headers.origin === url.origin, '请求来源无效。', 403)
      if (req.url === '/pair') return await pair(req,res)
      check(paired && req.headers['x-desk-token'] === token, '请刷新页面并重新配对。', 401)
      check(/^\/api\/[a-zA-Z]+$/.test(req.url), '不支持此操作。', 404)
      check(req.headers['content-type']?.split(';')[0] === 'application/json', '需要 JSON 请求。', 415)
      forward(req, res, desktop, desktopKey)
    } catch (error) {
      if (res.destroyed || res.headersSent) return
      res.writeHead(error instanceof WebError ? error.status : 500, {'Content-Type':'application/json; charset=utf-8'})
      res.end(JSON.stringify({error:publicError(error)}))
    }
  })
  // Reject other networks before processing HTTP. Include incomplete TLS
  // handshakes in shutdown so stopping phone access releases the port at once.
  const sockets = new Set()
  server.maxConnections = 32
  server.on('connection', socket => {
    if (closing || !subnet.check(socket.remoteAddress)) return socket.destroy()
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  function close() {
    if (!closing) {
      clearTimeout(timer)
      clearInterval(heartbeat)
      closing = new Promise(resolve => server.close(resolve))
      for (const socket of sockets) socket.destroy()
    }
    return closing
  }

  server.listen(port,address)
  await once(server,'listening')
  url = new URL('https://' + address + ':' + server.address().port)
  timer = setTimeout(close,pairTime)
  // Never silently switch a paired phone to another service on the same port.
  heartbeat = setInterval(async () => {
    if (await desktopToken(desktop).catch(()=>null) !== desktopKey) close()
  },15000)
  return {url:url.origin, code, certificate:new X509Certificate(tls.cert), close}
}
