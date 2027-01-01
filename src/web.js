import { readFile } from 'node:fs/promises'
import { check } from './validation.js'

// Deliberate allowlist. Never serve arbitrary paths from a selected project.
const assets = new Map([['/', ['index.html', 'text/html']]])
for (const [type, files] of [
  ['text/css', ['styles.css', 'detail.css', 'teams.css','workspace.css']],
  ['text/javascript', ['app.js', 'api.js', 'chat.js', 'composer.js', 'sidebar.js', 'projects.js',
    'messages.js', 'activity.js', 'render.js', 'storage.js', 'settings.js', 'models.js', 'summary.js', 'iteration.js', 'templates.js', 'history.js', 'choices.js', 'rules.js', 'attachments.js','changes.js','teams.js','workspace.js','inspector.js','preferences.js','notifications.js']],
  ['image/svg+xml', ['icon.svg', 'desk.svg']],
  ['image/webp', ['terminal.webp']]
]) {
  for (const file of files) assets.set('/' + file, [file, type])
}

export function pageHeaders(res, pairing = false) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', pairing ? 'same-origin' : 'no-referrer')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action " + (pairing ? "'self'" : "'none'"))
}

export async function servePage(req, res, token) {
  const file = assets.get(req.url)
  check(file, '没有这个页面。', 404)
  const content = await readFile(new URL('../public/' + file[0], import.meta.url))
  const type = file[1].startsWith('image/') ? file[1] : file[1] + '; charset=utf-8'
  res.writeHead(200, { 'Content-Type': type })
  res.end(req.url === '/' ? content.toString('utf8').replace('__DESK_TOKEN__', token).replace('__DESK_WORKSPACE__','1') : content)
}
