import { el, icon, avatar } from './render.js'

// Native selects remain the source of the form value. A single floating
// listbox stays inside its owning dialog so modal focus never escapes it.
let open
const triggers = new WeakMap()

export function focusChoice(select) { (triggers.get(select) || select).focus() }

function close(restore = false) {
  if (!open) return
  const { panel, trigger } = open
  open = null
  panel.remove()
  trigger.setAttribute('aria-expanded','false')
  trigger.removeAttribute('aria-controls')
  if (restore) trigger.focus({preventScroll:true})
}

function place() {
  if (!open) return
  const { trigger, panel, list } = open
  if (!trigger.getClientRects().length) return close()
  const rect = trigger.getBoundingClientRect()
  const viewport = window.visualViewport
  const top = (viewport?.offsetTop || 0) + 8
  const bottom = top + (viewport?.height || innerHeight) - 16
  const below = bottom - rect.bottom - 6
  const above = rect.top - top - 6
  const up = below < Math.min(320, list.scrollHeight + 64) && above > below
  panel.style.width = Math.min(innerWidth-20,Math.max(222,rect.width)) + 'px'
  panel.style.maxHeight = Math.min(348,Math.max(110,up ? above : below)) + 'px'
  panel.style.left = Math.max(10,Math.min(rect.left,innerWidth-panel.offsetWidth-10)) + 'px'
  panel.style.top = Math.max(top,up ? rect.top-panel.offsetHeight-6 : Math.min(rect.bottom+6,bottom-panel.offsetHeight)) + 'px'
}

function show(select, trigger, name) {
  if (open?.trigger === trigger) return close(true)
  close()
  const panel = el('div','choice-panel')
  const list = el('div','choice-list')
  list.id = select.id + 'Options'
  list.setAttribute('role','listbox')
  list.setAttribute('aria-label',name)
  const searchable = select.id.endsWith('List') || select.length > 7
  const search = el('input')
  search.placeholder = '搜索' + name
  search.autocomplete = 'off'
  search.setAttribute('aria-label',search.placeholder)
  const control = searchable ? search : list
  if (searchable) {
    search.setAttribute('role','combobox')
    search.setAttribute('aria-expanded','true')
    search.setAttribute('aria-controls',list.id)
    const bar = el('div','choice-search')
    bar.append(icon('search'),search)
    panel.append(bar)
  } else list.tabIndex = -1
  panel.append(list)
  const items = () => Array.from(list.querySelectorAll('[role=option]'))
  let index
  function highlight(i, scroll = true) {
    const all = items()
    if (!all.length) return control.removeAttribute('aria-activedescendant')
    all[index]?.classList.remove('highlight')
    index = (i + all.length) % all.length
    const row = all[index]
    row.classList.add('highlight')
    control.setAttribute('aria-activedescendant',row.id)
    if (scroll) {
      const top = row.offsetTop
      if (top < list.scrollTop) list.scrollTop = top
      if (top + row.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top+row.offsetHeight-list.clientHeight
    }
  }
  function choose(row) {
    if (!row || select.matches(':disabled')) return
    close(true)
    if (select.value === row.dataset.value) return
    select.value = row.dataset.value
    select.dispatchEvent(new Event('change',{bubbles:true}))
  }
  function render() {
    const query = search.value.trim().toLowerCase()
    const matched = Array.from(select.options).filter(o => !o.hidden && !o.disabled &&
      [o.text,o.dataset.note,o.dataset.detail].some(s => s?.toLowerCase().includes(query)))
    const names = matched.map(o => o.text)
    const rows = matched.map((o,i) => {
      const row = el('div','choice-item')
      row.dataset.value = o.value
      row.id = list.id + i
      row.setAttribute('role','option')
      row.setAttribute('aria-selected',String(o.selected))
      if (select.id === 'configProfile') row.append(avatar(o.value,names))
      const label = el('span','choice-label',o.text)
      if (o.dataset.detail) label.append(el('small','',o.dataset.detail))
      row.append(label)
      if (o.dataset.note) row.append(el('small','choice-note',o.dataset.note))
      if (o.selected) row.append(icon('check'))
      row.onpointermove = () => { if (index !== i) highlight(i,false) }
      row.onmousedown = e => e.preventDefault()
      row.onclick = () => choose(row)
      return row
    })
    list.replaceChildren(...rows)
    if (!rows.length) list.append(el('p','choice-empty',query ? '未找到匹配项' : '暂无可选项'))
    place()
    highlight(Math.max(0,matched.findIndex(o=>o.selected)))
  }
  panel.onkeydown = e => {
    if (e.isComposing) return
    if (e.key === 'Tab') return close(true)
    if (e.key === 'ArrowDown') highlight(index + 1)
    else if (e.key === 'ArrowUp') highlight(index - 1)
    else if (e.key === 'Home' && !search.value) highlight(0)
    else if (e.key === 'End' && !search.value) highlight(-1)
    else if (e.key === 'Enter' || (e.key === ' ' && !searchable)) choose(items()[index])
    else if (e.key === 'Escape') close(true)
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  search.oninput = render
  trigger.closest('dialog,.popover').append(panel)
  trigger.setAttribute('aria-expanded','true')
  trigger.setAttribute('aria-controls',list.id)
  open = {trigger, panel, list, render}
  render()
  control.focus({preventScroll:true})
}

export function syncChoice(select) {
  const trigger = triggers.get(select)
  if (!trigger) return
  const current = select.selectedOptions[0]
  trigger.disabled = select.disabled
  trigger.replaceChildren()
  const title = current?.text || '请选择'
  if (select.id === 'configProfile' && current) trigger.append(avatar(current.value,Array.from(select.options,o=>o.value)))
  trigger.append(el('span','choice-value',title))
  if (current?.dataset.note) trigger.append(el('small','choice-note',current.dataset.note))
  trigger.append(icon('chevron'))
  trigger.title = [title,current?.dataset.note].filter(Boolean).join(' · ')
  trigger.setAttribute('aria-label', trigger.dataset.name + '，' + trigger.title)
  if (open?.trigger === trigger) {
    if (trigger.matches(':disabled') || select.hidden) close()
    else open.render()
  }
}

export function setupChoices() {
  for (const select of document.querySelectorAll('select')) {
    const label = select.labels[0]
    const name = label?.firstChild.textContent.trim() || '选项'
    const trigger = el('button','choice-button')
    trigger.type = 'button'
    trigger.id = select.id+'Button'
    trigger.dataset.name = name
    trigger.setAttribute('aria-haspopup','listbox')
    trigger.setAttribute('aria-expanded','false')
    if (select.hasAttribute('aria-describedby')) trigger.setAttribute('aria-describedby',select.getAttribute('aria-describedby'))
    if (label) label.htmlFor = trigger.id
    select.classList.add('choice-source')
    select.after(trigger)
    triggers.set(select,trigger)
    trigger.onclick = () => show(select,trigger,name)
    trigger.onkeydown = e => {
      if (!['ArrowUp','ArrowDown'].includes(e.key)) return
      e.preventDefault()
      show(select,trigger,name)
    }
    const sync = () => syncChoice(select)
    new MutationObserver(sync).observe(select,{childList:true,attributeFilter:['disabled','hidden']})
    select.addEventListener('change',sync)
    sync()
  }
  function outside(e) {
    if (open && !open.panel.contains(e.target) && !open.trigger.contains(e.target)) close()
  }
  document.addEventListener('pointerdown',outside,true)
  document.addEventListener('focusin',outside,true)
  // Dialog close events are queued. A different dialog may already have a
  // menu open by the time an earlier picker reports that it closed.
  document.addEventListener('close',event=>{
    if (open && !event.target.open && event.target.contains(open.trigger)) close()
  },true)
  window.addEventListener('resize',place)
  window.visualViewport?.addEventListener('resize',place)
  document.addEventListener('scroll', e => {
    if (open && e.target instanceof Element && !open.panel.contains(e.target)) close()
  },true)
}
