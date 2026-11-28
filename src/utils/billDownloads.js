// Telegram's SDK is loaded in ordinary browsers too. Its presence alone is not detection.
export const telegramWebApp = () => {
  const app = globalThis.window?.Telegram?.WebApp
  return app && (app.initData || (app.platform && app.platform !== 'unknown')) ? app : null
}

function openBillBlob(blob, filename, preview = false) {
  const url = URL.createObjectURL(blob)
  let link
  try {
    link = document.createElement('a')
    link.href = url
    if (preview) link.target = '_blank'
    else link.download = filename
    link.rel = 'noopener noreferrer'
    document.body.appendChild(link)
    link.click()
  } finally {
    link?.remove()
    // Immediate revocation races the browser's download, especially for ZIPs.
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}

export function saveBrowserBill(blob, filename) {
  openBillBlob(blob, filename)
}

export function openBillPreview(blob) {
  openBillBlob(blob, undefined, true)
}

// Mobile browsers (Android Chrome, iOS Safari, in-app webviews) allow at most one
// download per tap, so multi-file batches must be bundled into a single file there.
export const isMobileBrowser = () => {
  if (typeof window === 'undefined') return false
  const ua = navigator.userAgent || ''
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile|IEMobile|Opera Mini/i.test(ua)
  const touchMac = navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1 // iPadOS
  const coarse = window.matchMedia?.('(pointer: coarse)')?.matches && window.innerWidth < 1024
  return Boolean(uaMobile || touchMac || coarse)
}

// Every iOS browser is WebKit. Programmatic blob downloads there are unreliable
// (Chrome/Firefox/Edge on iOS and in-app browsers often drop them silently), so
// those get a "Save" dialog whose tap opens the native share sheet instead.
export const isIOSBrowser = () => {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

// Android in-app webviews (Facebook, Instagram, Line, generic "wv" webviews).
export const isInAppWebView = () => {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /\bwv\b|FBAN|FBAV|Instagram|Line\//i.test(ua)
}

// Environments where a file must be saved from a fresh tap (share sheet / picker)
// rather than fired automatically after the PDF is built.
export const needsManualSave = () => Boolean(telegramWebApp()) || isIOSBrowser() || isInAppWebView()

// Chrome / Edge desktop let the user pick a folder once; every file is then written
// straight into it, which is the only way to save many files from one click there.
export const supportsDirectorySave = () =>
  typeof window !== 'undefined' &&
  typeof window.showDirectoryPicker === 'function' &&
  !telegramWebApp() &&
  !isMobileBrowser()

// Must be awaited FIRST inside the click handler (before any fetch) so the
// browser still has the user's activation. Returns:
//   handle     → folder chosen, write files into it
//   null       → user cancelled the picker
//   undefined  → picker unavailable, fall back to another strategy
export async function pickBillDirectory() {
  if (!supportsDirectorySave()) return undefined
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite', startIn: 'downloads' })
    if (typeof handle.queryPermission === 'function') {
      let perm = await handle.queryPermission({ mode: 'readwrite' })
      if (perm !== 'granted' && typeof handle.requestPermission === 'function') {
        perm = await handle.requestPermission({ mode: 'readwrite' })
      }
      if (perm !== 'granted') return undefined
    }
    return handle
  } catch (error) {
    if (error?.name === 'AbortError') return null
    // SecurityError (no activation, sandboxed iframe) / TypeError → let caller fall back
    return undefined
  }
}

async function writeBillToDirectory(directory, blob, filename) {
  const fileHandle = await directory.getFileHandle(filename, { create: true })
  const writable = await fileHandle.createWritable()
  try {
    await writable.write(blob)
    await writable.close()
  } catch (error) {
    try { await writable.abort() } catch { /* Preserve the original write/close error. */ }
    throw error
  }
}

// options.directory → a FileSystemDirectoryHandle from pickBillDirectory(); every
// added file is written there instead of triggering a browser download.
export function createBillDownloadBatch(onReady, options = {}) {
  const { directory = null } = options
  const manual = needsManualSave()
  const files = []
  let saved = 0
  return {
    async add(blob, filename) {
      if (directory) {
        await writeBillToDirectory(directory, blob, filename)
      } else if (manual) {
        files.push({ blob, filename })
      } else {
        saveBrowserBill(blob, filename)
        // Give the browser time to register each download before the next one
        // (Firefox / Safari desktop accept sequential downloads with a short gap).
        await new Promise(resolve => setTimeout(resolve, saved === 0 ? 150 : 350))
      }
      saved++
    },
    get count() { return saved },
    finish() { if (files.length) onReady(files) },
  }
}

export function billShareFile(blob, filename) {
  if (typeof File === 'undefined') return null
  const file = new File([blob], filename, { type: blob.type || (filename.endsWith('.zip') ? 'application/zip' : 'application/pdf') })
  try {
    return navigator.share && navigator.canShare?.({ files: [file] }) ? file : null
  } catch { return null }
}

// Invoke directly from a fresh click, before any asynchronous work consumes activation.
export async function saveBillFile(blob, filename) {
  if (typeof window.showSaveFilePicker === 'function') {
    const handle = await window.showSaveFilePicker({ suggestedName: filename })
    const writable = await handle.createWritable()
    try {
      await writable.write(blob)
      await writable.close()
    } catch (error) {
      try { await writable.abort() } catch { /* Preserve the original write/close error. */ }
      throw error
    }
    return 'File saved.'
  }
  const file = billShareFile(blob, filename)
  if (file) {
    await navigator.share({ files: [file] })
    return 'Shared with the selected app. Save it there if needed.'
  }
  saveBrowserBill(blob, filename)
  return telegramWebApp()
    ? 'Download requested; this Telegram client may block it. Check Downloads. If missing, use PDF preview or open Bills in a browser.'
    : 'Download requested. Check your Downloads or Files app.'
}