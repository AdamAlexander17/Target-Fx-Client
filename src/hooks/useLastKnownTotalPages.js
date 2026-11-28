import { useRef } from 'react'

// Keeps the last known page count on screen while a fresh page is loading.
//
// Most modules mark the previous result as "stale" as soon as the page number
// changes, which made their total collapse to 0 and the "x / N" indicator flash
// "/ 1" until the new response arrived. Passing `isCurrent = false` while the
// new result is pending returns the previous count instead.
//
//   totalPages – the freshly computed count (may be NaN / null while loading)
//   isCurrent  – true once `totalPages` reflects the active query
//   fallback   – what to return before any count is known (default 1)
export default function useLastKnownTotalPages(totalPages, isCurrent = true, fallback = 1) {
  const lastKnown = useRef(fallback)
  const valid = Number.isFinite(totalPages) && totalPages >= 1
  if (isCurrent && valid) lastKnown.current = totalPages
  return lastKnown.current
}
