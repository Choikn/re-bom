'use client'

import { useEffect, useRef, useState } from 'react'
import { clusterMarkers } from '@/lib/map-clustering'
import { type KakaoLatLng, type KakaoMap, type KakaoNs, type KakaoOverlay, loadKakao } from '@/lib/kakao'

/**
 * 한반도 지도. 카카오 지도 키(NEXT_PUBLIC_KAKAO_JS_KEY)가 있으면 카카오 지도, 없거나 못 불러오면 OpenStreetMap(Leaflet).
 * 화면은 아래 props 만 씁니다. 지도 제공처를 바꿀 때는 이 파일의 '엔진'만 바꿉니다.
 */
export type MapMarker = {
  id: string
  lat: number
  lng: number
  /** 원 크기 (px) */
  radius: number
  tone: 'forest' | 'sage' | 'peach' | 'muted'
  /** 마우스를 올리면 보이는 글 */
  tooltip: string
  /** 원 안에 숫자 등 */
  label?: string
  /** true 면 원 대신 글자 길이에 맞춘 알약 모양 (예: '경기 23') */
  pill?: boolean
}
/** 내 위치. accuracy(m)가 있으면 오차 범위를 원으로 그림 */
type Point = { lat: number; lng: number; accuracy?: number }
type Focus = { lat: number; lng: number; zoom?: number } | null

/** 지도 엔진: 카카오 · Leaflet 이 같은 일을 하도록 */
type Engine = {
  setMarkers(markers: MapMarker[], selectedId: string | null | undefined, onSelect: (id: string, memberIds?: string[]) => void, cluster?: boolean, shelterStyle?: boolean): void
  setMe(me: Point | null): void
  setSearchPoint(point: Point | null): void
  focus(f: Focus): void
  /** 칸 크기가 바뀌었을 때 지도를 다시 맞춤 (마지막 위치 유지) */
  resize(): void
  destroy(): void
}

const TONE = { forest: '#3f5233', sage: '#8fa978', peach: '#e3936a', muted: '#b9bfae' }
const TILE_URL = process.env.NEXT_PUBLIC_MAP_TILE_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
const KOREA: [[number, number], [number, number]] = [[33.1, 125.6], [38.45, 129.6]]

/** 점 하나의 HTML (두 엔진 공통) */
function markerElement(mk: MapMarker, selected: boolean, onSelect: (id: string) => void, shelterStyle = false) {
  if (shelterStyle) {
    const el = document.createElement('button')
    const clustered = mk.id.startsWith('cluster:')
    const color = selected ? '#e87542' : '#475569'

    el.type = 'button'
    el.title = mk.tooltip
    el.setAttribute('aria-label', mk.tooltip)
    el.setAttribute('aria-pressed', String(selected))
    el.style.cssText = 'position:relative;display:flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;cursor:pointer;outline-offset:4px'

    if (clustered) {
      const size = mk.radius * 2
      el.style.width = `${size}px`
      el.style.height = `${size}px`
      el.style.borderRadius = '50%'
      el.style.background = color
      el.style.border = '2px solid white'
      el.style.boxShadow = `0 0 0 3px ${color}18,0 3px 9px #0002`
      el.style.color = '#fff'
      el.style.fontSize = '14px'
      el.style.fontWeight = '700'
      el.textContent = mk.label ?? ''
    } else {
      el.style.width = `${mk.radius * 2}px`
      el.style.height = `${mk.radius * 2}px`
      el.style.overflow = 'visible'
      el.innerHTML = `<svg width="28" height="35" viewBox="0 0 34 43" style="flex-shrink:0;overflow:visible;filter:drop-shadow(0 2px 3px #0003);transform:translateY(-11px)" aria-hidden="true"><path d="M17 41C13 34 2 25 2 16a15 15 0 0 1 30 0c0 9-11 18-15 25Z" fill="${color}" stroke="white" stroke-width="2"/><path d="M9 16l8-7 8 7v9H9Z" fill="white"/><path d="M14 25v-7h6v7" fill="${color}"/></svg>`
    }

    el.addEventListener('click', e => {
      e.stopPropagation()
      onSelect(mk.id)
    })

    return el
  }
  const el = document.createElement('span')
  const size = mk.radius * 2
  el.className = `${mk.pill ? 'map-pill' : 'map-dot'} tone-${mk.tone}${selected ? ' selected' : ''}`
  el.style.background = selected ? TONE.forest : TONE[mk.tone]
  if (mk.pill) el.style.fontSize = `${Math.max(10, Math.min(14, mk.radius))}px`
  else { el.style.width = `${size}px`; el.style.height = `${size}px` }
    if (selected) {
    el.style.outline = '3px solid #ffffff'
    el.style.boxShadow = '0 0 0 3px #3f5233'
  }
  el.textContent = mk.label ?? ''
  el.title = mk.tooltip
  el.setAttribute('role', 'button')
  el.setAttribute('aria-label', mk.tooltip)
  el.tabIndex = 0
  el.addEventListener('click', e => { e.stopPropagation(); onSelect(mk.id) })
  el.addEventListener('keydown', e => { if (e.key === 'Enter') onSelect(mk.id) })
  return el
}

function searchPointElement() {
  const el = document.createElement('span')
  el.setAttribute('aria-label', 'Search origin')
  el.style.cssText = 'display:block;position:relative;width:24px;height:24px;pointer-events:auto'

  el.innerHTML = `<svg width="24" height="24" viewBox="0 0 36 36" style="position:absolute;left:0;top:0;overflow:visible"><circle cx="18" cy="18" r="13" fill="#2563eb" fill-opacity=".15" stroke="white" stroke-width="3"/><circle cx="18" cy="18" r="12" fill="none" stroke="#2563eb" stroke-width="2"/><path d="M18 1v10M18 25v10M1 18h10M25 18h10" stroke="#2563eb" stroke-width="2.5" stroke-linecap="round"/><circle cx="18" cy="18" r="4" fill="#2563eb"/></svg>`

  const label = document.createElement('span')
  label.textContent = '\uac80\uc0c9 \uae30\uc900 \uc704\uce58'
  label.style.cssText = 'position:absolute;top:29px;left:50%;transform:translateX(-50%);white-space:nowrap;padding:5px 9px;border-radius:6px;background:white;color:#1d4ed8;font-size:12px;font-weight:700;box-shadow:0 2px 8px #0002'
  el.title = label.textContent ?? ""

  return el
}

function meElement() {
  const el = document.createElement('span')
  el.className = 'map-me'
  el.title = '내 위치'
  return el
}

/** Leaflet zoom ↔ 카카오 level (대략) */
const kakaoLevel = (zoom: number) => Math.max(1, Math.min(14, Math.round(19.5 - zoom)))

function kakaoEngine(k: KakaoNs, box: HTMLElement, onMapClick: (p: Point) => void): Engine {
  const m = k.maps
  const map: KakaoMap = new m.Map(box, { center: new m.LatLng(36.0, 127.8), level: 12, scrollwheel: true })
  map.setMaxLevel(14)
  map.addControl(new m.ZoomControl(), m.ControlPosition.RIGHT)
  // 전국: 남한이 화면을 채우도록 (setBounds 는 한 단계 멀리 잡혀 직접 맞춤)
  const isMapVisible = () => box.clientWidth > 0 && box.clientHeight > 0
  const showKorea = () => {
    if (!isMapVisible()) return
    map.relayout()
    const bounds = new m.LatLngBounds()
    bounds.extend(new m.LatLng(33.1, 125.6))
    bounds.extend(new m.LatLng(38.45, 129.6))
    map.setBounds(bounds, 0, 0, 0, 0)
  }
  showKorea()
  const handleClick = (e: { latLng: KakaoLatLng }) => {
    onMapClick({
      lat: e.latLng.getLat(),
      lng: e.latLng.getLng(),
    })
  }

  const constrainCenter = () => {
    const center = map.getCenter()
    const lat = center.getLat()
    const lng = center.getLng()

    const nextLat = Math.max(33.0, Math.min(38.7, lat))
    const nextLng = Math.max(124.5, Math.min(130.9, lng))

    if (lat !== nextLat || lng !== nextLng) {
      map.setCenter(new m.LatLng(nextLat, nextLng))
    }
  }

  m.event.addListener(map, 'dragend', constrainCenter)
  m.event.addListener(map, 'idle', constrainCenter)
  m.event.addListener(map, 'click', handleClick)

  let redrawKakao: (() => void) | null = null
  let overlays: KakaoOverlay[] = []
  let meOverlays: KakaoOverlay[] = []
  let searchOverlay: KakaoOverlay | null = null
  let last: Focus = null
  return {
    setMarkers(markers, selectedId, onSelect, cluster = false, shelterStyle = cluster) {
      if (redrawKakao) {
        m.event.removeListener(map, 'zoom_changed', redrawKakao)
      }

      redrawKakao = () => {
        overlays.forEach(o => o.setMap(null))

        const zoom = 19.5 - map.getLevel()

        overlays = clusterMarkers(markers, zoom, cluster, !shelterStyle).map(group => {
          const mk = group.marker
          const active = group.members.some(item => item.id === selectedId)

          const selectMarker = () => {
            if (group.members.length > 1) {
              if (map.getLevel() <= 1) {
                onSelect(mk.id, group.members.map(item => item.id))
                return
              }
              map.setCenter(new m.LatLng(mk.lat, mk.lng))
              map.setLevel(Math.max(1, map.getLevel() - 2), { animate: true })
            } else {
              onSelect(mk.id)
            }
          }

          const o = new m.CustomOverlay({
            position: new m.LatLng(mk.lat, mk.lng),
            content: markerElement(mk, active, selectMarker, shelterStyle),
            xAnchor: 0.5,
            yAnchor: 0.5,
            zIndex: active ? 10 : 1,
            clickable: true,
          })

          o.setMap(map)
          return o
        })
      }

      redrawKakao()
      m.event.addListener(map, 'zoom_changed', redrawKakao)
    },
    setMe(me) {
      meOverlays.forEach(o => o.setMap(null))
      meOverlays = []
      if (me) {
        const at = new m.LatLng(me.lat, me.lng)
        if (me.accuracy) meOverlays.push(new m.Circle({ center: at, radius: me.accuracy, strokeWeight: 1, strokeColor: '#2f7de1', strokeOpacity: 0.6, fillColor: '#2f7de1', fillOpacity: 0.12 }))
        meOverlays.push(new m.CustomOverlay({ position: at, content: meElement(), xAnchor: 0.5, yAnchor: 0.5, zIndex: 20 }))
      }
      meOverlays.forEach(o => o.setMap(map))
    },
    setSearchPoint(point) {
      searchOverlay?.setMap(null)
      searchOverlay = null
      if (point) {
        searchOverlay = new m.CustomOverlay({
          position: new m.LatLng(point.lat, point.lng),
          content: searchPointElement(),
          xAnchor: 0.5,
          yAnchor: 0.5,
          zIndex: 30,
        })
        searchOverlay.setMap(map)
      }
    },
    focus(f) {
      last = f
      if (!isMapVisible()) return
      map.relayout()
      if (!f) { showKorea(); return }
      // 중심을 먼저 옮기고 확대한다 (확대 애니메이션 중의 panTo 는 무시돼 먼 곳으로 못 감)
      map.setCenter(new m.LatLng(f.lat, f.lng))
      if (f.zoom !== undefined) map.setLevel(kakaoLevel(f.zoom), { animate: true })
    },
    resize() {
      if (!isMapVisible()) return
      map.relayout()
      if (!last) {
        showKorea()
      } else {
        if (last.zoom !== undefined) map.setLevel(kakaoLevel(last.zoom))
        map.setCenter(new m.LatLng(last.lat, last.lng))
      }
    },
    destroy() { if (redrawKakao) m.event.removeListener(map, 'zoom_changed', redrawKakao); m.event.removeListener(map, 'dragend', constrainCenter); m.event.removeListener(map, 'idle', constrainCenter); m.event.removeListener(map, 'click', handleClick); overlays.forEach(o => o.setMap(null)); meOverlays.forEach(o => o.setMap(null)); searchOverlay?.setMap(null); box.innerHTML = '' },
  }
}

async function leafletEngine(box: HTMLElement, onMapClick: (p: Point) => void, shelterStyle = false): Promise<Engine> {
  const L = await import('leaflet')
  const map = L.map(box, { zoomControl: true, scrollWheelZoom: true, attributionControl: true, minZoom: shelterStyle ? 5 : 6, maxZoom: shelterStyle ? 17 : 13, zoomSnap: shelterStyle ? 1 : 0.25, zoomDelta: 1, doubleClickZoom: !shelterStyle })
    L.tileLayer(TILE_URL, {
    attribution: ATTRIBUTION,
    maxZoom: 18,
    noWrap: shelterStyle,
  }).addTo(map)

  if (shelterStyle) {
    map.setMaxBounds([[32.5, 123.5], [39.5, 133]])
    map.options.maxBoundsViscosity = 1

    const tilePane = map.getPane('tilePane')
    if (tilePane) {
      tilePane.style.filter = 'none'
    }
  }
  const isMapVisible = () => box.clientWidth > 0 && box.clientHeight > 0
  let pendingFocus: Focus | undefined

  if (isMapVisible()) {
    map.fitBounds(KOREA, { animate: false })
  } else {
    map.setView([35.85, 127.75], 7, { animate: false })
    pendingFocus = null
  }
  let clickTimer: ReturnType<typeof setTimeout> | null = null

  const cancelPendingClick = () => {
    if (clickTimer !== null) {
      clearTimeout(clickTimer)
      clickTimer = null
    }
  }

  map.on('click', e => {
    cancelPendingClick()
    clickTimer = setTimeout(() => {
      clickTimer = null
      onMapClick({ lat: e.latlng.lat, lng: e.latlng.lng })
    }, 300)
  })

  map.on('dblclick', e => {
    cancelPendingClick()

    if (shelterStyle) {
      const delta = e.originalEvent.shiftKey ? -2 : 2
      const zoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + delta))
      map.setZoomAround(e.containerPoint, zoom)
    }
  })
  map.on('zoomstart', cancelPendingClick)
  map.on('dragstart', cancelPendingClick)
  map.on('unload', cancelPendingClick)
  let redrawMarkers: (() => void) | null = null
  const layer = L.layerGroup().addTo(map)
  const meLayer = L.layerGroup().addTo(map)
  const searchLayer = L.layerGroup().addTo(map)
  const icon = (el: HTMLElement, mk?: MapMarker) => L.divIcon({ className: '', html: el, iconSize: mk && !mk.pill ? [mk.radius * 2, mk.radius * 2] : [0, 0], iconAnchor: mk && !mk.pill ? [mk.radius, mk.radius] : [0, 0] })
  return {
    setMarkers(markers, selectedId, onSelect, cluster = false, shelterStyle = cluster) {
      if (redrawMarkers) map.off('zoomend', redrawMarkers)

      redrawMarkers = () => {
        layer.clearLayers()

        for (const group of clusterMarkers(markers, map.getZoom(), cluster, !shelterStyle)) {
          const mk = group.marker
          const active = group.members.some(m => m.id === selectedId)

          const selectMarker = () => {
            if (group.members.length > 1) {
              if (map.getZoom() >= map.getMaxZoom()) {
                onSelect(mk.id, group.members.map(item => item.id))
                return
              }
              map.flyTo([mk.lat, mk.lng], Math.min(map.getMaxZoom(), map.getZoom() + 2))
            } else {
              onSelect(mk.id)
            }
          }

          L.marker([mk.lat, mk.lng], {
            icon: icon(markerElement(mk, active, selectMarker, shelterStyle), mk),
            keyboard: false,
            zIndexOffset: active ? 1000 : mk.radius,
          }).addTo(layer)
        }
      }

      redrawMarkers()
      map.on('zoomend', redrawMarkers)
    },
    setMe(me) {
      meLayer.clearLayers()
      if (me?.accuracy) L.circle([me.lat, me.lng], { radius: me.accuracy, weight: 1, color: '#2f7de1', opacity: 0.6, fillColor: '#2f7de1', fillOpacity: 0.12 }).addTo(meLayer)
      if (me) L.marker([me.lat, me.lng], { icon: L.divIcon({ className: '', html: meElement(), iconSize: [18, 18], iconAnchor: [9, 9] }), zIndexOffset: 2000 }).addTo(meLayer)
    },
    focus(f) {
      if (!isMapVisible()) {
        pendingFocus = f
        return
      }

      pendingFocus = undefined
      map.invalidateSize({ pan: false, animate: false })

      if (f) {
        map.flyTo([f.lat, f.lng], f.zoom ?? map.getZoom(), { duration: 0.6 })
      } else {
        map.fitBounds(KOREA, { animate: false })
      }
    },
    setSearchPoint(point) {
      searchLayer.clearLayers()
      if (point) {
        L.marker([point.lat, point.lng], {
          icon: L.divIcon({
            className: '',
            html: searchPointElement(),
            iconSize: [24, 24],
            iconAnchor: [12, 12],
          }),
          interactive: false,
          keyboard: false,
          zIndexOffset: 3000,
        }).addTo(searchLayer)
      }
    },
    resize() {
      if (!isMapVisible()) return

      map.invalidateSize({ pan: false, animate: false })

      if (pendingFocus !== undefined) {
        const f = pendingFocus
        pendingFocus = undefined

        if (f) {
          map.setView([f.lat, f.lng], f.zoom ?? map.getZoom(), { animate: false })
        } else {
          map.fitBounds(KOREA, { animate: false })
        }
      }
    },
    destroy() { map.remove() },
  }
}

export function KoreaMap({ markers, selectedId, onSelect, onMapClick, cluster = false, shelterStyle = cluster, focus, resetVersion = 0, me = null, searchPoint = null, height = 520, label }: {
  markers: MapMarker[]
  selectedId?: string | null
  onSelect?: (id: string, memberIds?: string[]) => void
  onMapClick?: (p: Point) => void
  cluster?: boolean
  shelterStyle?: boolean
  /** 이 위치로 이동 (null 이면 전국) */
  focus?: Focus
  resetVersion?: number
  /** 내 위치 (파란 점) */
  me?: Point | null
  searchPoint?: Point | null
  height?: number
  label: string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [engine, setEngine] = useState<Engine | null>(null)
  const [provider, setProvider] = useState<'kakao' | 'osm' | null>(null)
  const select = useRef(onSelect)
  const mapClick = useRef(onMapClick)
  useEffect(() => { mapClick.current = onMapClick }, [onMapClick])
  useEffect(() => { select.current = onSelect }, [onSelect])

  // 지도 만들기 (브라우저에서만): 카카오 → 안 되면 Leaflet
  useEffect(() => {
    let cancelled = false
    let made: Engine | null = null
    ;(async () => {
      const k = await loadKakao()
      if (cancelled || !box.current) return
      made = k ? kakaoEngine(k, box.current, p => mapClick.current?.(p)) : await leafletEngine(box.current, p => mapClick.current?.(p), shelterStyle)
      if (cancelled) { made.destroy(); return }
      setProvider(k ? 'kakao' : 'osm')
      setEngine(made)
    })()
    return () => { cancelled = true; made?.destroy() }
  }, [])

  useEffect(() => { engine?.setMarkers(markers, selectedId, (id, memberIds) => select.current?.(id, memberIds), cluster, shelterStyle) }, [engine, markers, selectedId, cluster, shelterStyle])
  useEffect(() => { engine?.setMe(me) }, [engine, me])
  useEffect(() => { engine?.setSearchPoint(searchPoint) }, [engine, searchPoint])
  useEffect(() => { engine?.focus(focus ?? null) }, [engine, focus, resetVersion])
  // 지도를 만든 뒤 칸 크기가 바뀌면(옆 목록이 채워지는 등) 지도가 일부만 그려지거나 한쪽으로 치우친다
  useEffect(() => {
    if (!engine || !box.current) return
    let width = box.current.clientWidth
    let height = box.current.clientHeight

    const watch = new ResizeObserver(([entry]) => {
      const nextWidth = Math.round(entry.contentRect.width)
      const nextHeight = Math.round(entry.contentRect.height)

      if (nextWidth !== width || nextHeight !== height) {
        width = nextWidth
        height = nextHeight

        if (width > 0 && height > 0) {
          engine.resize()
        }
      }
    })
    watch.observe(box.current)
    // 지도를 만들 때 잰 크기와 지금 크기가 다를 수 있어 준비되면 한 번 맞춘다
    const first = requestAnimationFrame(() => engine.resize())
    return () => { watch.disconnect(); cancelAnimationFrame(first) }
  }, [engine])

  return <div className={`korea-map${provider ? ` provider-${provider}` : ''}`} ref={box} style={{ height }} role="region" aria-label={label} />
}
