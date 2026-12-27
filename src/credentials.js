import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { check, WebError } from './validation.js'

export function profileHome(profile, env) {
  return join(env?.HOME || homedir(), profile === 'default' ? '.codex' : '.codex-' + profile)
}

async function metadata(path) {
  try { return await lstat(path) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw new WebError('无法检查配置目录权限。', 409)
  }
}

// Check before spawning: the CLI itself opens auth.json and loads CODEX_HOME/.env.
export async function checkHome(home) {
  check((await metadata(home))?.isDirectory(), '配置目录无效或为共享链接。', 409)
  for (const name of ['.env', 'auth.json']) {
    const file = await metadata(join(home, name))
    check(!file || (file.isFile() && file.nlink === 1), '凭证文件为共享链接或受限文件，已停止使用该配置。', 409)
  }
}

export async function canWrite(home) {
  const file = await metadata(join(home, 'config.toml'))
  return !file || (file.isFile() && file.nlink === 1)
}

// Only use metadata as a freshness signal. Shared configs can change through
// their target, so they never use a cached summary.
export async function profileSnapshot(home) {
  const files = await Promise.all(['', 'config.toml', '.env', 'auth.json'].map(name => metadata(join(home, name))))
  if (!files[0]?.isDirectory() || files.slice(1).some(file => file && (!file.isFile() || file.nlink !== 1))) return null
  const stats = files.map((s, index) => s && [s.dev, s.ino, ...(index ? [s.size, s.mtimeMs, s.ctimeMs] : [])])
  const digest = items => createHash('sha256').update(JSON.stringify([home, items])).digest('hex')
  const [directory, , environment, auth] = stats
  return { version: digest(stats), credentials: digest([directory, environment, auth]) }
}

export async function profileStamp(home) {
  return (await profileSnapshot(home))?.version ?? null
}

// Only Desk-generated names can be resolved for /models. Never look up an arbitrary
// CLI env_key in process.env. Rotation also changes the conversation route.
export function managed(name) {
  return typeof name === 'string' && /^DESK_[A-F0-9]{24}_[A-F0-9]{24}_API_KEY$/.test(name)
}

function prefix(profile, id, url) {
  const scope = createHash('sha256').update(JSON.stringify([profile, id, url])).digest('hex')
  return 'DESK_' + scope.slice(0, 24).toUpperCase() + '_'
}

export function newKeyName(profile, id, url) {
  return prefix(profile, id, url) + randomBytes(12).toString('hex').toUpperCase() + '_API_KEY'
}

export function matchesKey(profile, provider) {
  return managed(provider.envKey) && provider.envKey.startsWith(prefix(profile, provider.id, provider.url))
}

export function validateKey(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9._~+\/-]{1,4096}={0,2}$/.test(value),
    '请输入有效的 API Key，不要包含 Bearer、空格或换行。')
  return value
}

async function readEnv(path) {
  let file
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await file.stat()
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024, '无法安全访问配置的 .env 文件。', 409)
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.readFile())
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new WebError('无法安全读取当前配置的 .env 文件，请检查文件类型、编码和权限。', 409)
  } finally { await file?.close() }
}

export async function savedKey(home, profile, provider) {
  check(matchesKey(profile, provider), 'API Key 与当前配置或地址不匹配，请重新设置。', 409)
  const env = await readEnv(join(home, '.env'))
  const line = env?.split(/\r?\n/).find(line => line.startsWith(provider.envKey + '='))
  return line ? validateKey(line.slice(provider.envKey.length + 1)) : null
}

async function replaceEnv(path, before, after) {
  const temp = path + '.desk-' + randomBytes(12).toString('hex')
  try {
    check(after === null || Buffer.byteLength(after) <= 1024 * 1024, '当前配置的 .env 文件过大，未写入。', 409)
    if (after !== null) await writeFile(temp, after, { mode: 0o600, flag: 'wx' })
    check(await readEnv(path) === before, '配置的 .env 已变化，请刷新后重试。', 409)
    if (after === null) await rm(path)
    else await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}

// Write just our assignment, preserving unrelated lines. Restore the previous
// file if Codex rejects the batch, without overwriting a concurrent edit.
export async function withKeyUpdate(home, previous, name, key, commit) {
  const path = join(home, '.env')
  const before = await readEnv(path)
  let after = before ?? ''
  if (managed(previous)) after = after.replace(new RegExp('^' + previous + '=.*(?:\\r?\\n|$)', 'gm'), '')
  if (name) {
    check(managed(name))
    if (after && !after.endsWith('\n')) after += '\n'
    after += name + '=' + validateKey(key) + '\n'
  }
  await replaceEnv(path, before, after)
  try { return await commit() }
  catch (error) {
    await replaceEnv(path, after, before)
    throw error
  }
}
