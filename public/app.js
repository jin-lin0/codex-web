import { $, icon, el } from './render.js'
import { pref, saveOptions, applyOptions, startPreferences } from './storage.js'
import { api,hasWorkspace,readEvents } from './api.js'
import { applyChatDefaults, beginTurn, lastInput, lastTurnStart, nameOf, newChat, projectRef, runTurn, ticket } from './chat.js'
import { setupSidebar, mobile, hideMobile } from './sidebar.js'
import { setupMessages } from './messages.js'
import { setupChanges } from './changes.js'
import { setupProjects } from './projects.js'
import { setupComposer } from './composer.js'
import { setupSettings } from './settings.js'
import { setupChoices } from './choices.js'
import { setupTemplates } from './templates.js'
import { defaultMode, handoffDue, limits, permissionModes } from './rules.js'

const {depth}=hasWorkspace ? await import('./preferences.js') : {depth:()=>0}

const jobs = new Map()
function pinned(profile) {
  try {
    const ids=JSON.parse(pref.get('pinned-'+profile))
    if (Array.isArray(ids)) return ids.filter(id=>typeof id==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
  } catch {}
  return []
}
function setPin(chat,value) {
  const ids=pinned(chat.profile).filter(id=>id!==chat.id)
  if (value) ids.unshift(chat.id)
  pref.set('pinned-'+chat.profile,JSON.stringify(ids))
  chat.pinned=value
}
const drafts = new Map()
let current = newChat(), chats = [], profiles = [], toastTimer
let listedProfile, listing, cursor, searching, selected
const handle = ({id,profile}) => ({id,profile})

function promptText(text,images) {
  return text.trim() || (images?.length ? '请分析上传的图片。' : '')
}

function canSendImages(chat) {
  if (chat.preparing) { toast('请等待图片处理完成。'); return false }
  if (chat.draftImages?.length>limits.images) { toast('每次最多发送 4 张图片。'); return false }
  return true
}

function toast(text) {
  clearTimeout(toastTimer)
  $('toast').textContent = text
  $('toast').hidden = false
  toastTimer = setTimeout(() => $('toast').hidden = true, text.length>25 ? 4000 : 2100)
}

function save(chat) {
  if (chat.messages.length) saveOptions(chat)
}

function search() {
  clearTimeout(searching)
  renderHistory()
  searching = setTimeout(()=>loadHistory(),250)
}

async function loadHistory(more = false) {
  clearTimeout(searching)
  listing?.abort()
  const profile = current.profile
  listedProfile = profile
  const query = $('search').value.trim().toLowerCase().slice(0,256)
  const controller = new AbortController()
  listing = controller
  $('reloadHistory').disabled = true
  if (!more) cursor = null
  $('moreHistory').hidden = true
  try {
    if (!profiles.includes(profile)) return
    const pins=pinned(profile)
    const result = await api('listChats',{profile,cursor:more ? cursor : undefined,query:query || undefined,
      pinned:hasWorkspace && !more && !query && pins.length?pins.slice(0,100):undefined},controller.signal)
    if (controller.signal.aborted || profile !== current.profile) return
    const existing = new Map(chats.filter(c=>c.profile===profile).map(c=>[c.id,c]))
    if (!more && !query) {
      const ids = new Set(result.items.map(item=>item.id))
      chats = chats.filter(c=>c.profile !== profile || !c.stored || jobs.has(c.id) || c===current
        || drafts.has(c.id) || c.draftImages?.length || c.preparing || ids.has(c.id))
    }
    for (const item of result.items) {
      item.pinned=pins.includes(item.id)
      const prior = existing.get(item.id)
      if (prior) {
        if (query) prior.match = query
        if (jobs.has(item.id)) continue
        prior.pinned=item.pinned
        prior.stored = true
        prior.native = item.native
        if (!prior.project && item.project) prior.project=item.project
        prior.updated = Math.max(prior.updated || 0,item.updated)
        prior.name = item.name
        if (prior===current) renderTitle()
      } else {
        chats.push(applyOptions({...item,stored:true,messages:[],match:query}))
      }
    }
    if (!query && !more) await reconnect(profile)
    cursor = result.nextCursor
    renderHistory()
  } catch(e) {
    if (!controller.signal.aborted) toast(e.message)
  } finally {
    if (listing === controller) {
      $('reloadHistory').disabled = false
      $('moreHistory').hidden = !cursor
    }
  }
}

async function openChat(chat, { fromSidebar = false } = {}) {
  if (chat.teamActive && !jobs.has(chat.id)) {
    await reconnect(chat.profile,false,chat.id).catch(e=>toast(e.message))
  }
  if (!chat.stored || jobs.has(chat.id) || (!chat.stale && chat.messages.at(-1)?.error)) return show(chat)
  if (chat.loading) return
  selected = chat
  chat.loading = true
  renderHistory()
  try {
    const recent=depth()
    const data = await api('openChat',{...handle(chat),recent:recent || undefined})
    if (selected !== chat) return
    chat.depth=recent
    if (jobs.has(chat.id)) return show(chat)
    chat.historyCursor=data.historyCursor
    chat.moreHistory=!!data.moreHistory
    const hasDraft = (current===chat ? composer.text : drafts.get(chat.id)) || chat.draftImages?.length || chat.preparing
    const draftMode = chat.mode
    Object.assign(chat,applyOptions(data),{stale:false,readOnly:data.readOnly,confirmProvider:data.confirmProvider})
    chat.confirmation = undefined
    if (hasDraft) chat.mode = draftMode
    else if (fromSidebar && !chat.readOnly) applyChatDefaults(chat)
    show(chat)
    if (chat.readOnly) toast(chat.readOnly)
  } catch(e) {
    toast(e.message)
  } finally {
    chat.loading = false
    if (current===chat) renderSession()
    renderHistory()
  }
}

// An existing service can still be running the previous paging protocol.
// Read only the first snapshot of a watch and leave the live stream attached.
async function expandedHistory(c,job,recent,signal) {
  let data
  if (job) {
    const stream=await api('watch',{...ticket(job),recent},signal)
    for await (const event of readEvents(stream)) {
      if (event.type==='snapshot') data={...event,messages:event.prior}
      break
    }
  } else data=await api('openChat',{...handle(c),recent},signal)
  if (!data || data.revision!==c.revision) throw new Error('对话刚刚更新，请再试一次。')
  const added=data.messages.length-(job ? lastTurnStart(c.messages) : c.messages.length)
  if (added<0 || !added && !data.moreHistory) throw new Error('暂时读不到更早的消息，请稍后重试。')
  return {...data,messages:data.messages.slice(0,added)}
}

async function loadOlder(all=false,manual=false) {
  const c=current,job=jobs.get(c.id)
  if (c.loading || c.paging || !c.moreHistory) return
  const controller=c.paging=new AbortController()
  const previous=c.messages
  const limit=all?0:depth()
  const nextDepth=(c.depth || 1)+limit
  renderSession()
  try {
    const page=c.historyCursor
      ? await api('earlier',{...handle(c),cursor:c.historyCursor,recent:limit || undefined},controller.signal)
      : await expandedHistory(c,job,limit && nextDepth<=100?nextDepth:undefined,controller.signal)
    if (controller.signal.aborted || current!==c || c.messages!==previous) return
    c.depth=nextDepth
    c.historyCursor=page.historyCursor
    c.moreHistory=!!page.moreHistory
    c.messages=[...page.messages,...previous]
    if (job) job.recent=c.moreHistory && nextDepth<=100?nextDepth:undefined
    messages.prepend(c,page.messages,renderSession)
    renderChanges()
    if (all || manual) toast(c.moreHistory?'已加载更早的消息，向上滚动查看':'已加载完整历史')
  } catch(e) {
    if (current===c && !controller.signal.aborted) toast(e.message)
  } finally {
    if (c.paging===controller) delete c.paging
    if (current===c) renderSession()
  }
}

function confirmAction(title, description, fn, name, label) {
  const dialog = $('action')
  $('actionTitle').textContent = title
  $('actionText').textContent = description
  $('newName').hidden = name === undefined
  $('newName').value = name || ''
  $('confirmAction').textContent = label || (name === undefined ? '确认删除' : '保存')
  $('confirmAction').classList.toggle('destructive', name === undefined && !label)
  $('confirmAction').onclick = () => {
    const value = $('newName').value.trim()
    if (name !== undefined && !value) return $('newName').focus()
    dialog.close()
    Promise.resolve(fn(value)).catch(e => toast(e.message))
  }
  dialog.showModal()
  if (name !== undefined) $('newName').select()
}

function confirmChats(action,items,run) {
  if (action==='restoreChat') return run()
  const target = items.length===1 ? '「'+nameOf(items[0])+'」' : '选中的 '+items.length+' 个对话'
  const scope = items[0].profile+' · '
  if (action==='archiveChat') {
    return confirmAction('归档对话',scope+'归档'+target+'？可在对话管理中恢复。',run,undefined,'归档')
  }
  const detail = items.some(c=>c.native) ? '关联的 CLI 线程、交接记录和摘要也会删除。' : ''
  confirmAction('永久删除对话',scope+'永久删除'+target+'？'+detail+'此操作无法撤销。',run)
}

function historyChanged(action,items) {
  const profile=items[0].profile
  if (action==='restoreChat') {
    if (profile===current.profile) loadHistory()
    return
  }
  if (profile===current.profile) listing?.abort()
  const ids=new Set(items.map(c=>c.id))
  const affected=chat=>chat?.profile===profile && ids.has(chat.id)
  if (action==='deleteChat') {
    for (const chat of items) {
      drafts.delete(chat.id)
      saveOptions(chat,true)
      setPin(chat,false)
    }
  } else if (affected(current) && composer.text) drafts.set(current.id,composer.text)
  if (affected(selected)) selected=null
  chats=chats.filter(c=>!affected(c))
  if (affected(current)) create({discard:true})
  else renderHistory()
}

async function remove(chat,action='deleteChat') {
  if (jobs.has(chat.id)) throw new Error('对话正在运行，请先停止。')
  if (chat.stored) await api(action,{...handle(chat),native:!!chat.native})
  else if (chat.messages.length) await api('forget',handle(chat))
  historyChanged(action,[chat])
}

function renderTitle() {
  const group = projects.match(current.project)
  const name = group && !current.messages.length ? group.name+' · 新对话' : nameOf(current)
  const crumb=$('projectCrumb')
  const folder=group?.name || current.project?.name
  crumb.hidden=$('crumbDivider').hidden=!folder || !current.messages.length
  crumb.querySelector('span').textContent=folder || ''
  crumb.title=projects.path(current.project) || folder || ''
  const title=$('title')
  title.textContent = name
  title.classList.toggle('untitled',!current.messages.length && !group)
  title.title = current.messages.length && !jobs.has(current.id) ? '重命名 · '+name : name
  document.title = name + ' · Codex Web'
}
function renderHistory() {
  if (listedProfile !== current.profile) loadHistory()
  const rows = chats.filter(c=>c.profile===current.profile).sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned) || b.updated-a.updated)
  sidebar.history(rows, current, jobs, drafts, projects.groups)
}
function renderSession() {
  const job = jobs.get(current.id)
  const earlier=$('earlier')
  earlier.hidden=!current.moreHistory
  earlier.disabled=!!current.paging
  earlier.textContent=current.paging?'正在加载更早的消息…':'加载更早的消息'
  const stats = current.stats
  const forceDue=handoffDue(current)
  $('title').disabled = !current.messages.length || !!job || !!current.loading
  $('title').setAttribute('aria-label',($('title').disabled?'':'重命名对话 · ')+$('title').textContent)
  $('projectCrumb').disabled=!!job
  const parts = []
  if (job?.goal) {
    const state=job.goal.state==='wait'?'等待重试':job.goal.state==='input'?'等待答复':job.goal.persistent?'持续优化中':'目标执行中'
    parts.push(state+' · 续做 '+job.goal.used+'/'+job.goal.limit)
  }
  if (stats) {
    if (stats.segment > 1) parts.push('第 ' + stats.segment + ' 段')
    if (stats.context != null) parts.push('上下文 ' + stats.context + '%')
    if (stats.calls) parts.push('调用 ' + stats.calls)
    if (forceDue) parts.push(job?.goal?'等待强制交接':'下轮自动交接')
    if (stats.totalTokens) parts.push(stats.totalTokens.toLocaleString() + ' tokens')
  }
  $('usageLabel').textContent = parts.join('  ·  ')
  $('sessionBar').hidden = !job?.teamKey && !parts.length && (!current.stored || !!job || !!current.readOnly)
  const pending=!!current.handoff && !job
  const teamKey=job?.teamKey || current.leadTeam
  $('teamShortcut').hidden=pending || !teamKey || !projects.groups.some(group=>group.key===teamKey)
  $('teamShortcut').querySelector('span').textContent=job?'团队进度':'统筹调度'
  $('usageLabel').hidden=pending
  $('handoffPending').hidden=$('summaryShortcut').hidden=!pending
  $('sessionBar').classList.toggle('scheduled',pending)
  const context = stats?.contextWindow && stats.contextTokens!=null
    ? '上下文 '+stats.contextTokens.toLocaleString()+' / '+stats.contextWindow.toLocaleString()+' tokens（最近一次用量 / CLI 报告的窗口）\n' : ''
  $('usageLabel').title = context+'按 CLI 用量通知估算，终端操作和部分重试可能未计入。'
  $('handoff').hidden = !!job || !current.stored || !!current.readOnly || !!forceDue
  $('handoff').textContent = pending ? '撤销' : '交接到新线程'
  $('handoff').title = pending ? '撤销本次交接' : '下一条消息用摘要开启新线程'
  $('handoff').setAttribute('aria-pressed',String(!!current.handoff))
  composer.updateSend()
  const queue = job?.queue || []
  $('pendingMessages').hidden = !queue.length
  $('pendingMessages').replaceChildren(...queue.map((item,i)=>{
    const row = el('div')
    const remove = el('button','link-btn','移除')
    remove.onclick = ()=>control('remove',{itemId:item.id})
    const label = el('span','', (i+1)+'. '+(item.images?.length?'['+item.images.length+' 张图片] ':'')+item.text)
    label.title = item.text
    const edit=el('button','link-btn','取回')
    edit.title='移出队列并放回输入框'
    const owner=current
    edit.onclick=async ()=>{
      const value=owner===current ? composer.text : drafts.get(owner.id)
      if ((owner.draftImages?.length || 0)+(item.images?.length || 0)>limits.images) return toast('取回后图片会超过 4 张，请先移除图片。')
      if ((value?.length || 0)+item.text.length+(value?2:0)>$('prompt').maxLength) return toast('草稿过长，请先保存当前输入。')
      if (!await control('remove',{itemId:item.id})) return
      const draft=owner===current ? composer.text : drafts.get(owner.id)
      const text=[draft,item.text].filter(Boolean).join('\n\n')
      drafts.set(owner.id,text)
      if (item.images) owner.draftImages=[...(owner.draftImages || []),...item.images]
      if (owner===current) { composer.setText(text); composer.showImages(); composer.focus() }
    }
    row.append(label,edit,remove)
    return row
  }))
}

function renderControls() {
  $('conversation').classList.toggle('empty', !current.messages.length)
  composer.render(current, profiles, projects, jobs.get(current.id))
  renderSession()
  renderChanges()
}

async function control(action,values={}) {
  const owner = current
  const job = jobs.get(owner.id)
  if (!job || job.stopping || (job.sending && action !== 'stop')) return
  const message = action==='steer' || action==='queue'
  const text = composer.text
  const images=owner.draftImages?.length ? owner.draftImages : undefined
  const prompt=promptText(text,images)
  if (message && (!canSendImages(owner) || !prompt)) return composer.focus()
  if (action === 'stop') {
    job.stopping = true
    job.status = '正在停止任务…'
    messages.refresh()
  }
  try {
    job.sending = true
    composer.updateSend()
    await api('control',{...ticket(job),action,...values,...(message && {text:prompt,images})})
    if (message) {
      if (images && owner.draftImages===images) owner.draftImages=undefined
      if (owner===current) {
        if (text===composer.text) { composer.setText(''); drafts.delete(owner.id) }
        composer.showImages()
        composer.focus()
      } else if (drafts.get(owner.id)===text) drafts.delete(owner.id)
    }
    return true
  } catch (e) {
    job.stopping = false
    toast(e.message)
  } finally { job.sending = false; composer.updateSend() }
}

let teamStatusTimer
function trackTeam(profile) {
  clearTimeout(teamStatusTimer)
  if (chats.some(c=>c.profile===profile && c.teamActive)) {
    teamStatusTimer=setTimeout(()=>{
      if (profile!==current.profile) return
      reconnect(profile).catch(()=>trackTeam(profile))
    },5000)
  }
}

async function reconnect(profile, restore=false, target) {
  const active = await api('running',{profile})
  if (profile !== current.profile) return
  for (const chat of chats) {
    if (chat.profile===profile && chat.teamActive && !active.some(item=>item.id===chat.id)) {
      chat.teamActive=false
      chat.stored=true
    }
  }
  for (const item of active) {
    if (jobs.has(item.id)) {
      if (restore && !current.messages.length && !composer.text) {
        const selected = chats.find(c=>c.id===item.id && c.profile===profile)
        if (selected) show(selected)
      }
      continue
    }
    let chat = chats.find(c=>c.id===item.id && c.profile===profile)
    if (!chat) {
      chat = {...item,messages:[]}
      chats.push(chat)
    }
    // Keep a single full transcript stream for the team chat being viewed.
    // Subscribing to ten /watch streams would exhaust browser HTTP slots.
    if (item.teamKey && chat!==current && item.id!==target) {
      chat.teamActive=true
      chat.teamWaiting=item.waiting
      if (item.project) chat.project=item.project
      continue
    }
    chat.teamActive=false
    chat.messages = []
    const job = beginTurn(chat,item.name)
    job.request.runId = item.runId
    job.watch = true
    job.teamKey=item.teamKey
    job.teamHost=item.teamHost
    job.teamRole=item.teamRole
    if (item.teamRole==='lead') chat.leadTeam=item.teamKey
    jobs.set(chat.id,job)
    if ((restore && !current.messages.length && !composer.text) || chat===current) show(chat)
    monitor(chat,job)
  }
  trackTeam(profile)
  renderHistory()
}

function rememberDraft() {
  const value = composer.text
  if (value) drafts.set(current.id, value)
  else drafts.delete(current.id)
  if (current.messages.length) return
  chats = chats.filter(c => c !== current)
  if (value.trim() || current.draftImages?.length || current.preparing) {
    current.updated = Date.now()
    chats.unshift(current)
  }
}

function show(chat, { discard = false, append = false } = {}) {
  selected = null
  const switching = current !== chat
  const watching=jobs.get(current.id)
  if (switching && watching?.teamKey) {
    watching.detached=true
    watching.controller.abort()
    jobs.delete(current.id)
    current.teamActive=true
    trackTeam(current.profile)
  }
  if (switching) current.paging?.abort()
  if (switching && !discard) rememberDraft()
  current = chat
  if (switching) $('home').scrollTop=0
  if (chat.profile) pref.set('profile', chat.profile)
  composer.closeMenus()
  hideMobile()
  if (switching) composer.setText(drafts.get(chat.id) || '')
  renderTitle()
  renderHistory()
  // Settle composer height before scrolling to the active message so the
  // approval buttons don't shift after the user returns to a running chat.
  renderControls()
  messages.render(chat, jobs.get(chat.id), append)
  if (!mobile.matches) composer.focus()
}

function create({ profile = current.profile, project = current.project, discard = false, mode } = {}) {
  $('search').value = ''
  if (!profiles.includes(profile)) profile = profiles[0] || ''
  show(newChat(profile, project, mode), { discard })
}

function chooseProfile(profile, connectionChanged = false) {
  if (profile !== current.profile || connectionChanged) {
    // Keep the previous mode only when no explicit new-chat mode is set.
    if (current.messages.length) return create({profile,mode:startPreferences().mode==='auto' ? current.mode : undefined})
    selected = null
    $('search').value = ''
    current.profile = profile
    current.confirmation = undefined
    current.model = current.effort = ''
    if (drafts.has(current.id)) drafts.set(current.id, composer.text)
    pref.set('profile', profile)
  }
  hideMobile()
  composer.closeMenus()
  renderControls()
  renderHistory()
  composer.focus()
}

function chooseProject(project, requestedMode) {
  if (current.messages.length && current.project?.id !== project?.id) return create({project,mode:requestedMode})
  const previous = current.project
  current.project = projectRef(project)
  if (!project || !previous) {
    // An explicit draft choice takes priority over a saved default. When
    // following the project, adding/removing a folder selects the mode.
    if (requestedMode) current.mode=requestedMode
    else if (startPreferences().mode==='auto' || (!project && current.mode==='workspace')) current.mode=undefined
  }
  if (previous?.id!==project?.id || requestedMode) current.confirmation=undefined
  save(current)
  renderTitle()
  if (previous && current.messages.length && JSON.stringify(previous.extra || []) !== JSON.stringify(current.project.extra)) {
    toast('工作目录已更新')
  }
  renderControls()
  renderHistory()
  composer.focus()
}

async function refresh() {
  $('refresh').disabled = true
  let warning = ''
  try {
    profiles = (await api('profiles')).profiles
    if (!profiles.length) warning = '还没有可用配置，请在右上角的配置管理中新建。'
  } catch (e) { profiles = []; warning = e.message }
  $('notice').hidden = !warning
  $('notice').textContent = warning
  $('connection').dataset.status = warning ? 'error' : 'ok'
  $('connection').title = warning ? '配置不可用' : '本机已连接'
  $('connection').querySelector('b').textContent = $('connection').title
  $('refresh').disabled = false
  $('manage').disabled = false
  if (!current.profile) {
    const remembered = pref.get('profile')
    current.profile = profiles.includes(remembered) ? remembered : profiles[0] || ''
  }
  renderControls()
  renderHistory()
}

async function send(retry = false) {
  const chat = current
  const job = jobs.get(chat.id)
  if (job?.teamRole==='lead') {
    return confirmAction('停止自主调度','统筹及其本次派发的成员任务将一并停止。已写入的文件会保留。',
      ()=>current===chat && jobs.get(chat.id)===job && control('stop'),undefined,'停止全组')
  }
  if (job) return control('stop')
  if (!retry && workspace.expand()) return
  if (chat.readOnly) return toast(chat.readOnly)
  if (chat.stale) return openChat(chat)
  if (!projects.has(chat.project) || (chat.mode==='workspace' && !chat.project)) return projects.open(chat)
  if (!profiles.includes(chat.profile)) return toast('请先选择可用的 CLI 配置。')
  const prompt = promptText(composer.text,chat.draftImages)
  if (!retry && (!prompt || !canSendImages(chat))) return
  if (chat.confirmProvider) {
    return confirmAction('继续 CLI 会话', '历史消息将随问题发往 '+chat.confirmProvider+'。请核对当前连接。',async()=>{
      if (current !== chat) return
      const linked = await api('attachChat',{...handle(chat),route:chat.route})
      if (current !== chat) return
      chat.confirmProvider = null
      chat.revision = linked.revision
      if (chat.messages.length !== linked.messages.length) return openChat(chat)
      await send(retry)
    },undefined,'确认并发送')
  }
  if (chat.loading) return
  if (chat.paging) return toast('正在读取历史，请稍后发送。')
  if (!retry?.analysisVersion && chat.goalLimit && !$('goalLimit').reportValidity()) return
  if (chat.mode==='full' && chat.confirmation?.mode!=='full') return composer.bindFullRoute(()=>send(retry))
  if (chat.mode==='enhanced' && chat.confirmation?.mode!=='enhanced') return composer.confirmEnhanced(()=>send(retry))
  const turn = beginTurn(chat, prompt, retry)
  jobs.set(chat.id, turn)
  if (!retry) {
    chat.draftImages=undefined
    composer.setText('')
    drafts.delete(chat.id)
  }
  chats = [chat, ...chats.filter(c => c !== chat)]
  save(chat)
  show(chat, { append: !retry })
  await monitor(chat,turn)
}

async function monitor(chat,turn) {
  turn.recent=depth()
  await runTurn(chat, turn, (type,data) => {
    if (type === 'ready') save(chat)
    if (type === 'warning') toast(turn.warning)
    if (type === 'approval' || type === 'resolved' || type==='next' || type==='activity' && data?.goal) renderHistory()
    if (current !== chat) return
    if (type==='changes' || type==='ready') renderChanges()
    if (type==='steered' || (type==='replace' && turn.steers.length)) {
      messages.updateInputs(chat,type==='replace')
    } else if (['next','snapshot'].includes(type) || (type==='ready' && data.rotated)) {
      renderControls()
      messages.render(chat,turn,false,true)
      renderTitle()
    } else {
      if (['usage','ready','queue','started','status'].includes(type) || data?.goal) renderSession()
      messages.refresh()
    }
  })
  if (turn.detached) return
  jobs.delete(chat.id)
  if (turn.unsent?.length) {
    const draft = [...turn.unsent,current === chat ? composer.text : drafts.get(chat.id)].filter(Boolean).join('\n\n')
    if (turn.unsentImages) chat.draftImages=[...turn.unsentImages,...(chat.draftImages || [])]
    drafts.set(chat.id,draft)
    if (current === chat) composer.setText(draft)
    toast('未发送的排队消息已放回草稿。')
  }
  if (turn.reload) {
    renderControls()
    chat.stale = true
    chat.stored = true
    if (current === chat) {
      await reconnect(chat.profile).catch(()=>{})
      if (!jobs.has(chat.id)) await openChat(chat)
    }
    return
  }
  if (chat.stale && current === chat && !composer.text) {
    const user=lastInput(chat.messages)
    chat.draftImages=[...(user.images || []),...(chat.draftImages || [])]
    composer.setText(user.text)
    toast('会话已有更新，问题已放回输入框。请重新打开对话。')
  }
  if (turn.projectExpired) {
    projects.invalidate(chat.project)
    if (current !== chat && current.project?.id === chat.project.id) renderControls()
  }
  if (chats.includes(chat)) save(chat)
  renderHistory()
  if (current === chat) {
    messages.finish(chat, turn.answer)
    renderControls()
  }
}

document.querySelectorAll('[data-icon]').forEach(n => n.append(icon(n.dataset.icon)))
setupChoices()
const renderChanges=setupChanges(()=>current,toast)
document.querySelectorAll('dialog .close').forEach(n => n.onclick = () => n.closest('dialog').close())
const templates = setupTemplates(renderControls)
const openSettings = setupSettings(toast, refresh, chooseProfile, policy => {
  if (policy && current.stats) {
    current.stats.force=policy.auto?policy.force:null
    current.stats.contextDue=!!(policy.auto && policy.contextForce && current.stats.context>=policy.contextForce)
    renderSession()
  }
  return composer.reloadDefaults()
},templates,{confirmChats,historyChanged},(previous,next)=>{
  if (current.stored || current.messages.length || jobs.has(current.id)) return
  if (previous.mode!==next.mode) {
    current.mode=next.mode==='auto' ? undefined : next.mode
    current.confirmation=undefined
  }
  if (previous.goal!==next.goal || previous.limit!==next.limit || previous.persistent!==next.persistent) {
    current.goalLimit=next.goal ? next.limit : undefined
    current.goalPersistent=next.goal && next.persistent
  }
  renderControls()
})
const projects = setupProjects({
  select:chooseProject, toast, confirmAction,
  create(project) {
    const group=projects.match(project)
    if (group) pref.set('fold-project-'+group.key,'0')
    create({project})
  },
  refresh() { renderHistory(); renderControls(); renderTitle() }
})
function saveAsTemplate(text) {
  composer.closeMenus()
  openSettings(profiles,current.profile,'openTemplates',current)
  templates.fromDraft(text)
}
async function retryAnalysis(chat,last) {
  const mode=chat.mode || defaultMode(chat.project)
  if (mode==='chat') return toast('请先选择工具模式，再重新分析。')
  try {
    const settings=await api('iteration')
    if (chat!==current || last!==chat.messages.at(-1) || jobs.has(chat.id)) return
    if (settings.timeoutMinutes===undefined) return toast('请重启本机服务并刷新页面，再重新分析。')
    const target=settings.profile ? settings.profile+' · '+settings.model : '当前主模型'
    const goal=chat.stats?.goal
    const budget=goal ? '（剩余 '+(goal.limit-goal.used)+' 次）' : ''
    confirmAction('重新分析上次成果？',
      '使用'+permissionModes[mode]+'，将已保存的目标和成果交给 '+target+' 重新分析。不会重发原问题。有建议时主模型会继续执行'+budget+'。',
      ()=>chat===current && last===chat.messages.at(-1) && !jobs.has(chat.id) && send({analysisVersion:settings.version}),
      undefined,'重新分析')
  } catch (error) { toast(error.message) }
}

const messages = setupMessages(action => {
  const last = current.messages.at(-1)
  if (action==='analysis') return retryAnalysis(current,last)
  if (last?.needsNewChat) return create()
  if (action==='continue') {
    composer.setText(composer.text || '请先核对已完成的操作和当前文件状态，再继续上次未完成的任务，避免重复执行。')
    return composer.focus()
  }
  if ((current.native && (last?.started || last?.stopped)) || last?.steps?.length) {
    return confirmAction('重新执行原任务？','会再次发送原问题。已执行的操作不会撤销。',()=>{
      const input=lastInput(current.messages)
      current.draftImages=input.images
      composer.showImages()
      composer.setText(input.text)
      return send()
    },undefined,'重新执行')
  }
  return send(true)
}, saveAsTemplate, message=>workspace.fork(message), loadOlder)
$('handoff').onclick = () => {
  current.handoff = !current.handoff
  renderSession()
  composer.focus()
}
$('summaryShortcut').onclick = () => {
  composer.closeMenus()
  openSettings(profiles, current.profile,'openSummary',current)
}
$('enqueue').onclick = () => control('queue')
$('steer').onclick = () => control('steer')
const composer = setupComposer({
  templates, submit: () => send(), follow:control, chooseProfile, refresh, chooseProject: mode => projects.open(current,null,mode), toast,
  changeMode(mode, route) {
    if (jobs.has(current.id)) return
    current.mode = mode
    current.confirmation = route ? {mode,route} : undefined
    save(current)
    renderControls()
    composer.focus()
  },
  changeOptions(chat, model, effort) {
    chat.model = model
    chat.effort = effort
    if (chats.includes(chat)) save(chat)
    if (chat === current) renderControls()
  }
})
function renameChat(chat) {
  if (jobs.has(chat.id) || chat.loading) return
  confirmAction('重命名对话', '', async name=>{
    if (chat.stored) await api('renameChat',{...handle(chat),name})
    chat.name=name
    renderHistory()
    renderTitle()
  },nameOf(chat))
}
$('title').onclick=()=>renameChat(current)
$('projectCrumb').onclick=()=>projects.open(current)

let teamRefresh, teamPanel
const teamActions={
  profile:()=>current.profile,profiles:()=>profiles,chats:()=>chats,toast,confirm:confirmAction,
  async openChat(profile,id) {
    if (profile!==current.profile) create({profile,project:null})
    await reconnect(profile,false,id)
    if (current.profile!==profile) return
    let chat=chats.find(c=>c.profile===profile && c.id===id)
    if (!chat) {
      chat={profile,id,messages:[],stored:true,native:true}
      chats.push(chat)
    }
    await openChat(chat)
  },
  refresh(profile,event) {
    if (profile!==current.profile) return
    if (event.id===current.id && event.type==='running') reconnect(profile).catch(e=>toast(e.message))
    clearTimeout(teamRefresh)
    teamRefresh=setTimeout(()=>{
      if (profile===current.profile) loadHistory()
    },500)
  }
}
async function showTeam(group,lead) {
  if (!hasWorkspace) return restart()
  // Static assets can be newer than a long-running server. Keep the rest of
  // chat available while its existing jobs still own the native writers.
  if (!teamPanel) {
    try {
      const {setupTeams}=await import('./teams.js')
      teamPanel ??= setupTeams(teamActions)
    } catch {
      return toast('团队功能未加载。请在已有任务结束后重启本机服务并刷新网页。')
    }
  }
  teamPanel(group,lead)
}

$('teamShortcut').onclick=()=>{
  const job=jobs.get(current.id)
  const group=projects.groups.find(item=>item.key===(job?.teamKey || current.leadTeam))
  if (!group) return
  if (job) return showTeam(group,job.teamRole==='lead'?undefined:{memberId:current.id,host:job.teamHost})
  const chat=current, text=composer.text
  if (chat.draftImages?.length || chat.preparing) return toast('统筹目标仅支持文字。请先单独处理图片。')
  showTeam(group,{id:chat.id,text,submitted(){
    if (current===chat && composer.text===text) composer.setText('')
    if (drafts.get(chat.id)===text) drafts.delete(chat.id)
  }})
}

const restart=()=>toast('已有任务结束后重启本机服务并刷新网页，即可使用新功能。')
const workspace=hasWorkspace ? (await import('./workspace.js')).setupWorkspace({
  chat:()=>current,composer,jobs,toast,confirm:confirmAction,projects,
  openChat:teamActions.openChat,showTeam,templates,loadOlder,create,send
}) : {expand:()=>false,fork:restart}
if (!hasWorkspace) $('taskCenter').onclick=$('workMenu').onclick=restart
Object.assign(teamActions,{notes:workspace.notes,git:workspace.git})
const sidebar = setupSidebar({
  pin(chat) {
    setPin(chat,!chat.pinned)
    renderHistory()
  },
  create: () => create(), show:chat => openChat(chat, { fromSidebar: true }), search,
  addProject:()=>projects.open(null),
  editProject:item=>projects.open(null,item),
  projectChat:item=>projects.start(item),
  team:showTeam,
  rename: renameChat,
  remove: (chat,action) => confirmChats(action,[chat],()=>remove(chat,action))
})
$('manageChats').onclick = () => {
  composer.closeMenus()
  openSettings(profiles,current.profile,'openChats',current)
}
$('allChats').onclick=()=>$('manageChats').click()
$('reloadHistory').onclick = async () => {
  $('reloadHistory').disabled = true
  await projects.load().catch(e=>toast(e.message))
  renderControls()
  renderTitle()
  await loadHistory()
  if (!listing) $('reloadHistory').disabled=false
}
$('moreHistory').onclick = () => loadHistory(true)
$('editTemplates').onclick = $('editFromMenu').onclick = () => {
  composer.closeMenus()
  openSettings(profiles,current.profile,'openTemplates',current)
}
$('draftTemplate').onclick = () => saveAsTemplate(composer.text)
$('manage').onclick = $('profileSettings').onclick = () => {
  composer.closeMenus()
  openSettings(profiles,current.profile,'openAccount',current)
}
$('manage').title = '设置 (' + (/Mac/.test(navigator.platform) ? '⌘ ,' : 'Ctrl + ,') + ')'
document.addEventListener('keydown', e => {
  if (e.isComposing || e.key!==',' || (!e.metaKey && !e.ctrlKey) || e.altKey || e.shiftKey) return
  if (document.querySelector('dialog[open]')) return
  e.preventDefault()
  $('manage').click()
})
$('clearAll').onclick = () => {
  $('info').close()
  const profile = current.profile
  const targets = chats.filter(c=>c.profile===profile && !c.native && c.stored && !jobs.has(c.id))
  if (!targets.length) return toast('当前配置没有可清空的仅聊天记录')
  confirmAction('清空仅聊天记录','将删除 '+profile+' 下的 '+targets.length+' 条仅聊天记录。原生会话会保留。',async()=>{
    for (const chat of targets) await remove(chat)
    toast('仅聊天记录已清空')
  })
}
$('newName').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) $('confirmAction').click() }

$('manage').disabled = true
// A tab can still be connected to an older local server until it restarts.
const illustration=$('welcome').querySelector('img')
const fallback=()=>{ illustration.src='/desk.svg' }
if (illustration.complete && !illustration.naturalWidth) fallback()
else illustration.addEventListener('error',fallback,{once:true})
renderTitle()
renderControls()
await projects.load().catch(e => toast(e.message))
await refresh()
if (current.profile) await reconnect(current.profile,true).catch(e=>toast(e.message))
if (!mobile.matches && !composer.text && document.activeElement === document.body) composer.focus()
