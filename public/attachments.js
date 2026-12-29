import { $, button, el, icon, imageThumb } from './render.js'
import { api } from './api.js'
import { limits } from './rules.js'

// Decode and re-encode locally. This strips filenames and EXIF, bounds the
// transport size, and preserves lossless screenshots when they fit.
async function prepareImage(file) {
  if (!['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error('请选择 PNG、JPEG 或 WebP 图片。')
  if (file.size>16*1024*1024) throw new Error('单张图片不能超过 16 MiB。')
  const bitmap=await createImageBitmap(file).catch(()=>null)
  if (!bitmap) throw new Error('无法解码图片，请检查文件是否完整。')
  const canvas=el('canvas')
  try {
    const ratio=Math.min(1,2560/Math.max(bitmap.width,bitmap.height))
    canvas.width=Math.max(1,Math.round(bitmap.width*ratio))
    canvas.height=Math.max(1,Math.round(bitmap.height*ratio))
    const ctx=canvas.getContext('2d')
    ctx.imageSmoothingQuality='high'
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height)
    const encode=(type,q)=>new Promise(resolve=>canvas.toBlob(resolve,type,q))
    let blob=file.type!=='image/jpeg' && await encode('image/png')
    if (!blob || blob.size>limits.imageBytes) {
      ctx.globalCompositeOperation='destination-over'
      ctx.fillStyle='white'
      ctx.fillRect(0,0,canvas.width,canvas.height)
      for (const quality of [.92,.78,.58,.4]) {
        blob=await encode('image/jpeg',quality)
        if (blob && blob.size<=limits.imageBytes) break
      }
    }
    if (!blob || blob.size>limits.imageBytes) throw new Error('图片处理后仍过大，请缩小后再试。')
    return await new Promise((resolve,reject)=>{
      const reader=new FileReader()
      reader.onload=()=>resolve(reader.result)
      reader.onerror=()=>reject(new Error('读取图片失败。'))
      reader.readAsDataURL(blob)
    })
  } finally {
    bitmap.close()
    canvas.width=canvas.height=0
  }
}

export function setupAttachments({updateSend,resize,toast}) {
  const box=$('prompt'), tray=$('imageTray'), form=$('composer'), input=$('imageInput')
  const picker=$('filePicker'), list=$('fileMatches'), hint=$('fileHint'), mention=$('mentionFile')
  let chat, roots=[], request, timer, active=0, trigger
  function showImages() {
    tray.replaceChildren()
    const images=chat.draftImages || []
    tray.hidden=!images.length && !chat.preparing
    for (const [i,url] of images.entries()) {
      const tile=el('div','image-tile')
      const remove=button('x','移除图片 '+(i+1),()=>{
        chat.draftImages=images.filter((_,index)=>index!==i)
        showImages()
        box.focus()
      })
      tile.append(imageThumb(url,i),remove)
      tray.append(tile)
    }
    if (chat.preparing) tray.append(el('small','muted','正在处理图片…'))
    else if (images.length) {
      const over=images.length>limits.images
      tray.append(el('small',over?'error':'muted',over?'最多发送 4 张，请移除多余图片。'
        :images.length+' / '+limits.images+' · 发送时图片会交给当前服务商'))
    }
    $('addImage').disabled=!!chat.preparing || images.length>=limits.images
    updateSend()
  }

  async function add(files) {
    if (!files.length) return
    if (chat.preparing) return toast('请等待图片处理完成。')
    if ((chat.draftImages?.length || 0)+files.length>limits.images) return toast('每次最多添加 4 张图片。')
    const owner=chat
    hide()
    owner.preparing=true
    showImages()
    box.focus()
    try {
      for (const file of files) {
        try {
          const url=await prepareImage(file)
          owner.draftImages=[...(owner.draftImages || []),url]
        } catch (error) { toast(error.message) }
      }
    } finally {
      owner.preparing=false
      if (chat===owner) showImages()
    }
  }
  $('addImage').onclick=()=>input.click()
  input.onchange=()=>{
    const files=[...input.files]
    input.value=''
    add(files)
  }
  box.addEventListener('paste',event=>{
    const files=event.clipboardData?.files
    if (!files?.length) return
    event.preventDefault()
    add([...files])
  })
  form.ondragover=e=>{
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect='copy'
    form.classList.add('dragging')
  }
  form.ondragleave=e=>{ if (!form.contains(e.relatedTarget)) form.classList.remove('dragging') }
  form.ondrop=e=>{
    form.classList.remove('dragging')
    if (!e.dataTransfer.files.length) return
    e.preventDefault()
    add([...e.dataTransfer.files])
  }
  $('messages').addEventListener('attach-screenshot',e=>{
    const url=e.detail
    if (typeof url==='string' && url.startsWith('data:image/jpeg;base64,')) {
      add([new Blob([Uint8Array.from(atob(url.split(',')[1]),c=>c.charCodeAt(0))],{type:'image/jpeg'})])
    }
  })

  function hide() {
    clearTimeout(timer)
    request?.abort()
    request=trigger=null
    picker.hidden=true
    mention.setAttribute('aria-expanded','false')
    box.removeAttribute('aria-activedescendant')
  }
  function place() {
    if (picker.hidden) return
    const anchor=box.getBoundingClientRect()
    const top=window.visualViewport?.offsetTop || 0
    const bottom=top+(window.visualViewport?.height || innerHeight)
    const above=anchor.top-top, below=bottom-anchor.bottom
    const down=above<180 && below>above
    picker.style.width=Math.min(anchor.width,480)+'px'
    picker.style.left=anchor.left+'px'
    picker.style.maxHeight=Math.min(328,Math.max(95,(down?below:above)-18))+'px'
    picker.style.top=(down?anchor.bottom+6:Math.max(top+4,anchor.top-picker.offsetHeight-6))+'px'
  }
  function mark(index) {
    const rows=list.children
    if (!rows.length) return
    rows[active]?.setAttribute('aria-selected','false')
    active=(index+rows.length)%rows.length
    const row=rows[active]
    row.setAttribute('aria-selected','true')
    box.setAttribute('aria-activedescendant',row.id)
    row.scrollIntoView({block:'nearest'})
  }
  function replace(text,start,end) {
    if (box.value.length+text.length-(end-start)>box.maxLength) return toast('引用后将超过输入上限。')
    box.setRangeText(text,start,end,'end')
    box.focus()
    resize()
    updateSend()
  }
  function choose({index,path}) {
    if (!trigger || trigger.value!==box.value) return hide()
    const ref=index ? '['+(index+1)+'] '+roots[index].name+'/'+path : path
    const token='@'+(/[\s"\\]/.test(ref) ? JSON.stringify(ref) : ref)
    const {start,end}=trigger
    hide()
    replace(token+' ',start,end)
  }
  async function load(query,controller) {
    try {
      const result=await api('projectFiles',{projectId:roots[0].id,
        additionalProjectIds:roots.slice(1).map(p=>p.id),query},controller.signal)
      if (controller.signal.aborted) return
      for (const [i,item] of result.items.entries()) {
        const row=el('button')
        row.type='button'
        row.tabIndex=-1
        row.id='fileMatch-'+i
        row.setAttribute('role','option')
        row.setAttribute('aria-selected','false')
        const parts=item.path.split('/')
        const name=parts.pop()
        const dir=[roots.length>1 ? '['+(item.index+1)+'] '+roots[item.index].name : '',...parts].filter(Boolean).join('/')
        row.title=dir ? dir+'/'+name : name
        row.append(icon('fileCode'),el('bdi','',name),el('small','',dir))
        row.onclick=()=>choose(item)
        list.append(row)
      }
      hint.textContent=result.partial?'项目较大，仅显示部分结果':list.children.length?'↑ ↓ 选择 · Enter 引用':'没有匹配的文件'
      place()
      mark(0)
    } catch (error) {
      if (!controller.signal.aborted) { hint.textContent=error.message; place() }
    }
  }
  function search() {
    hide()
    const end=box.selectionStart
    if (!roots.length || end!==box.selectionEnd) return
    const match=/(?:^|[^a-zA-Z0-9_.+@-])@([^\s@"，。！？、；：]{0,256})$/.exec(box.value.slice(Math.max(0,end-259),end))
    if (!match) return
    const query=match[1]
    trigger={value:box.value,start:end-query.length-1,end}
    const controller=new AbortController()
    request=controller
    list.replaceChildren()
    picker.hidden=false
    mention.setAttribute('aria-expanded','true')
    hint.textContent='查找文件…'
    place()
    timer=setTimeout(()=>load(query,controller),100)
  }
  mention.onclick=()=>{
    if (!picker.hidden) { hide(); box.focus(); return }
    const prefix=/[a-zA-Z0-9_.+@-]$/.test(box.value.slice(0,box.selectionStart))?' @':'@'
    replace(prefix,box.selectionStart,box.selectionEnd)
    search()
  }
  list.onmousedown=e=>e.preventDefault()
  document.addEventListener('pointerdown',e=>{
    if (e.target!==box && !picker.contains(e.target) && !mention.contains(e.target)) hide()
  })
  document.addEventListener('focusin',e=>{
    if (e.target!==box && !picker.contains(e.target) && !mention.contains(e.target)) hide()
  })
  box.addEventListener('input',e=>e.isComposing?hide():search())
  box.addEventListener('compositionend',search)
  box.addEventListener('click',hide)
  window.addEventListener('resize',place)
  window.visualViewport?.addEventListener('resize',place)
  window.visualViewport?.addEventListener('scroll',place)
  $('conversation').addEventListener('scroll',place)
  return {
    hide, showImages,
    keydown(e) {
      if (picker.hidden || e.isComposing || e.keyCode===229) return false
      if (['ArrowLeft','ArrowRight','Home','End'].includes(e.key) || e.shiftKey) { hide(); return false }
      if (e.key==='Escape') hide()
      else if (e.key==='ArrowDown' || e.key==='ArrowUp') mark(active+(e.key==='ArrowDown'?1:-1))
      else if (e.key==='Enter' || e.key==='Tab') {
        if (list.children.length) list.children[active].click()
        else hide()
      } else return false
      e.preventDefault()
      return true
    },
    render(current,project) {
      hide()
      chat=current
      roots=project ? [project,...(project.extra || [])] : []
      mention.hidden=!roots.length
      showImages()
    }
  }
}
