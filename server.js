import { execFile } from 'node:child_process'
import { start } from './src/http.js'

const port = Number(process.env.PORT || 48621)
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('PORT 必须是 1 到 65535 之间的整数。')
  process.exit(1)
}

try {
  const app = await start({ port })
  console.log('Codex Web 已启动  ' + app.url + '\n按 Ctrl+C 停止服务。')
  if (process.argv.includes('--open') && process.platform === 'darwin') {
    execFile('/usr/bin/open', [app.url], error => {
      if (error) console.log('请打开浏览器访问 ' + app.url)
    })
  }
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    await app.close()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
} catch (error) {
  console.error(error.code === 'EADDRINUSE'
    ? '端口已占用，可运行 PORT=48622 node server.js'
    : '无法启动本地服务，请检查 Node.js 版本和系统权限。')
  process.exitCode = 1
}
