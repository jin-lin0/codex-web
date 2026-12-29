import { check, WebError } from './validation.js'

// Hand a released slot directly to the oldest waiter. Abort and queue expiry
// remove only that waiter, never a running browser or the next request.
export class PreviewQueue {
  #available
  #waiting=new Set()
  #waitMs
  constructor(slots=3,waitMs=60000) {
    this.#available=slots
    this.#waitMs=waitMs
  }

  async #acquire(signal) {
    signal.throwIfAborted()
    if (this.#available) {
      this.#available--
      return
    }
    check(this.#waiting.size<48,'浏览器验证队列已满，请减少并行请求后重试。',429)
    await new Promise((resolve,reject)=>{
      const finish=error=>{
        clearTimeout(timer)
        signal.removeEventListener('abort',cancel)
        this.#waiting.delete(finish)
        if (error) reject(error)
        else resolve()
      }
      const cancel=()=>finish(signal.reason)
      const timer=setTimeout(()=>finish(new WebError('浏览器验证排队超时，请稍后重试。',504)),this.#waitMs)
      this.#waiting.add(finish)
      signal.addEventListener('abort',cancel,{once:true})
    })
  }

  async run(signal,work) {
    await this.#acquire(signal)
    try {
      signal.throwIfAborted()
      return await work()
    } finally {
      const next=this.#waiting.values().next().value
      if (next) next()
      else this.#available++
    }
  }
}

// Use an owned timer. An inline AbortSignal.timeout in AbortSignal.any can
// lose its last strong reference on some Node versions.
export async function withDeadline(parent,ms,timeout,work) {
  parent.throwIfAborted()
  const control=new AbortController()
  const cancel=()=>control.abort(parent.reason)
  parent.addEventListener('abort',cancel,{once:true})
  const timer=setTimeout(()=>control.abort(timeout()),ms)
  try {
    const value=await work(control.signal)
    control.signal.throwIfAborted()
    return value
  } catch (error) {
    control.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timer)
    parent.removeEventListener('abort',cancel)
    control.abort()
  }
}
