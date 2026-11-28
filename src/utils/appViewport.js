// Telegram can expose a smaller visible area than the WebView's layout viewport.
// VisualViewport also accounts for the iOS keyboard without disabling page zoom.
export function initializeAppViewport(win = window, doc = document) {
  const root = doc.documentElement
  const telegram = win.Telegram?.WebApp?.initData ? win.Telegram.WebApp : null
  const visual = win.visualViewport
  const supportsDvh = typeof win.CSS?.supports === 'function' && win.CSS.supports('height', '100dvh')
  let frame = 0
  let lastHeight = ''
  let lastTop = ''
  const apply = () => {
    frame = 0
    const inner = win.innerHeight
    const visualHeight = visual?.height
    // The on-screen keyboard shrinks the visual viewport a lot; the browser's
    // URL bar only by a little and continuously while scrolling. Only the
    // keyboard case should drive the layout height, otherwise the whole page
    // re-flows on every scroll frame and flickers on phones.
    const keyboardOpen = Number.isFinite(visualHeight) && visualHeight > 0 && inner - visualHeight > 150
    let height
    if (telegram) {
      const heights = [inner, visualHeight, telegram.viewportStableHeight]
        .filter(value => Number.isFinite(value) && value > 0)
      height = `${Math.min(...heights)}px`
    } else if (keyboardOpen) {
      height = `${Math.round(visualHeight)}px`
    } else {
      height = supportsDvh ? '100dvh' : `${inner}px`
    }
    if (height !== lastHeight) {
      lastHeight = height
      root.style.setProperty('--app-viewport-height', height)
    }
    const top = `${keyboardOpen || (visual && visual.scale !== 1) ? Math.round(visual.offsetTop) : 0}px`
    if (top !== lastTop) {
      lastTop = top
      root.style.setProperty('--app-viewport-top', top)
    }
  }
  // Coalesce bursts of resize/scroll events into one style write per frame.
  const update = () => {
    if (frame) return
    frame = win.requestAnimationFrame ? win.requestAnimationFrame(apply) : (apply(), 0)
  }
  const updateTelegram = (event) => {
    if (event?.isStateStable === false) return
    update()
  }
  if (telegram) {
    root.dataset.telegram = 'true'
    telegram.onEvent?.('viewportChanged', updateTelegram)
    telegram.ready?.()
    telegram.expand?.()
  }
  apply()
  win.addEventListener('resize', update)
  visual?.addEventListener('resize', update)
  visual?.addEventListener('scroll', update)
  return () => {
    if (frame && win.cancelAnimationFrame) win.cancelAnimationFrame(frame)
    win.removeEventListener('resize', update)
    visual?.removeEventListener('resize', update)
    visual?.removeEventListener('scroll', update)
    telegram?.offEvent?.('viewportChanged', updateTelegram)
    delete root.dataset.telegram
    root.style.removeProperty('--app-viewport-height')
    root.style.removeProperty('--app-viewport-top')
  }
}
