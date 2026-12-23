import React, { useEffect, useState } from 'react'
import { Copy, Minus, Square, X } from 'lucide-react'

export function WindowControls() {
  const [maximized, setMaximized] = useState(false)
  const host = window.memoryHubDesktop && window.chrome?.webview
  useEffect(() => {
    if (!host) return
    const receive = event => {
      if (['maximized','restored'].includes(event.data)) setMaximized(event.data === 'maximized')
    }
    host.addEventListener('message', receive)
    return () => host.removeEventListener('message', receive)
  }, [host])
  if (!host) return null
  return <div className="window-controls">
    <button aria-label="最小化" title="最小化" onClick={() => host.postMessage('minimize')}><Minus/></button>
    <button aria-label={maximized ? '还原' : '最大化'} title={maximized ? '还原' : '最大化'} onClick={() => host.postMessage('maximize')}>
      {maximized ? <Copy/> : <Square/>}
    </button>
    <button aria-label="关闭到托盘" title="关闭到托盘" onClick={() => host.postMessage('close')}><X/></button>
  </div>
}
