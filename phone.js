import { phoneNetwork, startPhone } from './src/phone.js'
import { check, publicError } from './src/validation.js'

const localPort = Number(process.env.PORT || 48621)
try {
  check(Number.isInteger(localPort) && localPort > 0 && localPort <= 65535, 'PORT 必须是 1 到 65535 之间的整数。')
  const network = phoneNetwork(process.env.LAN_IP)
  const app = await startPhone({localPort, network})
  console.log(`
  Codex Web · 手机访问

  请用自己的手机连接同一可信 Wi-Fi，在浏览器中打开
  ${app.url}

  一次性配对码   ${app.code}    （5 分钟内有效）

  如浏览器提示证书不受信任，请先核对本次证书的 SHA-256 指纹
  ${app.certificate.fingerprint256}

  配对后可操作电脑上的项目和配置，请勿分享配对码。
  本次访问最长 24 小时。按 Control + C 关闭手机访问，电脑端继续运行。
`)
  process.once('SIGINT', app.close)
  process.once('SIGTERM', app.close)
  process.once('exit', () => console.log('手机访问已关闭。'))
} catch (error) {
  console.error(error.code === 'EADDRINUSE' ? '该地址的端口已被占用，请检查是否已经开启手机访问。' : publicError(error))
  process.exitCode = 1
}
