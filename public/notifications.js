// No push subscription or background polling. Only the open page can notify.
self.addEventListener('notificationclick',e=>{
  e.notification.close()
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(windows=>windows[0]?.focus()))
})
