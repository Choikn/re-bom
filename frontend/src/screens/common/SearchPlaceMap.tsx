'use client'

import { useEffect, useMemo, useState } from 'react'
import { AnimalPhoto } from '@/components/animal/AnimalPhoto'
import { Icon } from '@/components/icons/Icon'
import { KoreaMap } from '@/components/map/KoreaMap'
import { animalTitle } from '@/lib/animal'
import { ApiError, type AnimalSearchParams, fetchAnimals, fetchPlaces, fetchShelters, type PlaceCount } from '@/lib/api'
import { apiShelterPoint, DEFAULT_BASE, distanceKm, distanceLabel, groupByPlace, type Place, placeMarker, type Point, readMyLocation } from '@/lib/shelter-map'
import { useSearch } from '@/providers/SearchProvider'
import type { Animal, ShelterSummary } from '@/types/animal'

type Focus = { lat: number; lng: number; zoom: number } | null
type Me = Point & { accuracy: number }
/** 한 장소에서 불러온 아이들 (key: 장소 id + 검색 조건) */
type Picked = { key: string; animals: Animal[]; total: number; error: string | null }
const NEAR_ZOOM = 13
const LIST_PAGE = 100 // GET /animals 한 번에 받을 수 있는 최대
const LIST_PARALLEL = 3

/**
 * 문장으로 찾았을 때의 보호센터별 마릿수(12-08, E1 B안).
 * 지도 API(/animals/places)는 운영에서 문장을 쓰지 않아 목록보다 많이 세므로, 목록과 같은 요청으로 결과 전체(최대 1000마리)를
 * 받아 화면에서 보호센터별로 셉니다. 보호센터를 누르면 다시 부르지 않고 여기서 받은 아이들을 그대로 보여 줍니다
 * (보호센터만 걸러 다시 부르면 문장 검색의 기준점이 달라져 마릿수가 어긋남).
 */
async function countFromList(params: AnimalSearchParams, photo: File | null, signal: AbortSignal) {
  const first = await fetchAnimals({ ...params, page: 1, size: LIST_PAGE }, signal, photo)
  const pages = Math.ceil(first.total / LIST_PAGE)
  const rest: Animal[][] = []
  for (let start = 2; start <= pages; start += LIST_PARALLEL) {
    const batch = Array.from({ length: Math.min(LIST_PARALLEL, pages - start + 1) }, (_, i) =>
      fetchAnimals({ ...params, page: start + i, size: LIST_PAGE }, signal, photo).then(res => res.items))
    rest.push(...await Promise.all(batch))
  }
  const byShelter = new Map<string, Animal[]>()
  for (const a of [first.items, ...rest].flat()) {
    const reg = a.shelter?.regNo ?? ''
    byShelter.set(reg, [...(byShelter.get(reg) ?? []), a])
  }
  const items: PlaceCount[] = [...byShelter].map(([regNo, list]) => ({ regNo, count: list.length })).sort((a, b) => b.count - a.count)
  return { items, animals: byShelter }
}

// 보호센터 이름·주소는 한 번만 받는다 (지도 점에는 번호와 마릿수만 오므로)
let shelterList: Promise<Map<string, ShelterSummary>> | null = null
function shelterInfo() {
  shelterList ??= fetchShelters().then(list => new Map(list.map(s => [s.regNo, s]))).catch(e => { shelterList = null; throw e })
  return shelterList
}

/**
 * 검색 결과 지도 보기 (웹·앱 공통). 목록과 같은 조건의 결과 전체를 보호센터 위치별 점(마릿수)으로 보여 줍니다.
 * 점을 누르면 그 보호센터의 아이들을 목록과 같은 순서(문장·사진과 닮은 순)로 불러옵니다.
 * 가까운 순의 기준은 내 위치, 받지 못했으면 서울 강남구. 내 위치는 화면에서만 쓰고 저장·전송하지 않습니다.
 */
export function SearchPlaceMap({ onOpen, compact = false }: { onOpen: (a: Animal) => void; compact?: boolean }) {
  // 검색 전에도 목록과 같은 조건(보호 중인 전체 공고)으로 보여 줍니다(12-08)
  const { listParams, listPhoto } = useSearch()
  // 문장이 있으면 목록 결과로 직접 센다(countFromList). 사진도 그 결과에 영향을 주므로 키에 넣는다
  const fromList = !!listParams.q?.trim()
  const paramsKey = `${JSON.stringify(listParams)}#${listPhoto ? `${listPhoto.name}:${listPhoto.size}:${listPhoto.lastModified}` : ''}`
  const [counts, setCounts] = useState<{ key: string; items: PlaceCount[]; animals: Map<string, Animal[]> | null; error: string | null } | null>(null)
  const [names, setNames] = useState<Map<string, ShelterSummary>>(new Map())
  const [shelterStatus, setShelterStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [me, setMe] = useState<Me | null>(null)
  const [locating, setLocating] = useState<'idle' | 'busy' | 'denied'>('idle')
  const [focus, setFocus] = useState<Focus>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [clusterSelection, setClusterSelection] = useState<{ key: string; ids: string[] } | null>(null)
  const [picked, setPicked] = useState<Picked | null>(null)

  useEffect(() => {
    let active = true
    shelterInfo()
      .then(data => {
        if (active) { setNames(data); setShelterStatus('ready') }
      })
      .catch(() => {
        if (active) setShelterStatus('error')
      })
    return () => { active = false }
  }, [])

  // 검색 조건이 바뀌면 보호센터별 마릿수를 다시 받는다
  useEffect(() => {
    const controller = new AbortController()
    const load = fromList
      ? countFromList(listParams, listPhoto, controller.signal)
      : fetchPlaces(listParams, controller.signal).then(res => ({ items: res.items, animals: null }))
    load
      .then(res => setCounts({ key: paramsKey, ...res, error: null }))
      .catch(e => { if (!controller.signal.aborted) setCounts({ key: paramsKey, items: [], animals: null, error: e instanceof ApiError ? e.message : '지도를 불러오지 못했어요.' }) })
    return () => controller.abort()
  }, [paramsKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const loading = counts?.key !== paramsKey
  const items = useMemo(() => (counts?.key === paramsKey ? counts.items : []), [counts, paramsKey])
  const { places, unplaced } = useMemo(() => groupByPlace(items, p => apiShelterPoint(names.get(p.regNo))), [items, names])
  const total = items.reduce((n, p) => n + p.count, 0)
  const lost = unplaced.reduce((n, p) => n + p.count, 0)
  const base = me ?? DEFAULT_BASE
  const ordered = useMemo(() => [...places].sort((a, b) => distanceKm(base, a) - distanceKm(base, b)), [places, base])
  const selected = places.find(p => p.id === selectedId) ?? null
  const clusterPlaces = clusterSelection?.key === paramsKey
    ? ordered.filter(p => clusterSelection.ids.includes(p.id))
    : []
  const visiblePlaces = clusterPlaces.length ? clusterPlaces : ordered
  const countOf = (p: Place<PlaceCount>) => p.items.reduce((n, i) => n + i.count, 0)
  const nameOf = (p: Place<PlaceCount>) => {
    const byCount = [...p.items].sort((a, b) => b.count - a.count)
    return names.get(byCount[0].regNo)?.name ?? '보호소'
  }
  const infoOf = (p: Place<PlaceCount>) => names.get(p.items[0].regNo)
  const markers = useMemo(() => places.map(p => placeMarker(p.id, countOf(p), `${nameOf(p)} · ${countOf(p)}마리${p.precision === 'region' ? ' (대략 위치)' : ''}`, 'forest')), [places, names]) // eslint-disable-line react-hooks/exhaustive-deps

  // 고른 장소의 아이들: 같은 건물에 등록된 보호센터 번호를 한 번에, 목록과 같은 조건·순서로
  // 문장 검색: 마릿수를 센 목록 결과를 그대로 보여 준다(점의 숫자와 같게)
  const listAnimals = counts?.key === paramsKey ? counts.animals : null
  const pickKey = selected ? `${selected.id}#${paramsKey}#${listPhoto ? 'photo' : ''}` : ''
  useEffect(() => {
    if (!selected || listAnimals) return
    const controller = new AbortController()
    const shelter = selected.items.map(i => i.regNo).join(',')
    fetchAnimals({ ...listParams, shelter, page: 1, size: 100 }, controller.signal, listPhoto)
      .then(res => setPicked({ key: pickKey, animals: res.items, total: res.total, error: null }))
      .catch(e => { if (!controller.signal.aborted) setPicked({ key: pickKey, animals: [], total: 0, error: e instanceof ApiError ? e.message : '아이들을 불러오지 못했어요.' }) })
    return () => controller.abort()
  }, [pickKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const fromListShown = useMemo(() => {
    if (!selected || !listAnimals) return null
    const animals = selected.items.flatMap(i => listAnimals.get(i.regNo) ?? [])
    return { key: pickKey, animals, total: animals.length, error: null }
  }, [selected, listAnimals, pickKey])
  const shown = fromListShown ?? (picked?.key === pickKey ? picked : null)

  function choose(id: string | null, memberIds?: string[]) {
    if (memberIds && memberIds.length > 1) {
      setSelectedId(null)
      setClusterSelection({ key: paramsKey, ids: memberIds })
      return
    }
    setClusterSelection(null)
    setSelectedId(id)
    const p = places.find(x => x.id === id)
    if (p) setFocus({ lat: p.lat, lng: p.lng, zoom: 12 })
  }

  async function locate() {
    setLocating('busy')
    try {
      const here = await readMyLocation()
      setMe(here); setSelectedId(null); setClusterSelection(null); setFocus({ lat: here.lat, lng: here.lng, zoom: NEAR_ZOOM }); setLocating('idle')
    } catch { setLocating('denied') }
  }

  const baseLabel = me ? '내 위치' : `${DEFAULT_BASE.label}`
  return <div className={`place-map-wrap${compact ? ' compact' : ''}`}>
    <div className="place-map-tools">
      <button type="button" className="locate-button" onClick={locate} disabled={locating === 'busy'}><Icon name="pin" size={15} />{locating === 'busy' ? '위치를 찾는 중…' : me ? '내 위치 다시 찾기' : '내 위치에서 가까운 순'}</button>
      <span>{baseLabel}에서 가까운 보호소 순{me ? ` (오차 약 ${distanceLabel(me.accuracy / 1000)})` : ''}</span>
    </div>
    {locating === 'denied' && <p className="locate-status">위치를 가져오지 못했어요. 브라우저의 위치 권한을 확인해 주세요. 지금은 {DEFAULT_BASE.label} 기준이에요.</p>}
    <div className="place-map-layout">
      <KoreaMap label="검색 결과 보호소 지도" markers={markers} cluster={true} shelterStyle={false} selectedId={selectedId} onSelect={choose} me={me} focus={focus} height={compact ? 320 : 520} />
      <aside className="place-map-aside">
        {counts?.error && !loading
          ? <><h3>지도를 불러오지 못했어요</h3><p>{counts.error}</p></>
          : selected
            ? <>
              <button type="button" className="back-link" onClick={() => setSelectedId(null)}><Icon name="arrow" size={14} />보호소 목록</button>
              <h3>{nameOf(selected)}</h3>
              <p>{infoOf(selected)?.addr}{` · ${baseLabel}에서 ${distanceLabel(distanceKm(base, selected))}`}{selected.precision === 'region' && ' · 지도 위치는 대략이에요'}</p>
              {!shown
                ? <p className="place-map-note">불러오는 중…</p>
                : shown.error
                  ? <p className="place-map-note">{shown.error}</p>
                  : <>
                    {shown.animals.map(a => <button className="map-list-item" key={a.id} onClick={() => onOpen(a)}><div style={{ background: a.bg }}><AnimalPhoto animal={a} small /></div><span><strong>{animalTitle(a)}</strong><small>{a.weightLabel} · {a.color}</small></span><Icon name="arrow" size={16} /></button>)}
                    {shown.total > shown.animals.length && <p className="place-map-note">앞의 {shown.animals.length}마리만 보여요 (전체 {shown.total}마리)</p>}
                  </>}
            </>
            : <>
              <h3>이 친구들이 기다려요</h3>
              <p>{baseLabel}에서 가까운 보호소 순이에요. 점이나 보호소를 누르면 친구들을 볼 수 있어요. 방문 전 보호소에 꼭 확인해 주세요.</p>
              {loading && <p className="place-map-note">불러오는 중…</p>}
              {!loading && shelterStatus === 'ready' && total === 0 && <p className="place-map-note">조건에 맞는 친구가 없어요.</p>}
              {clusterPlaces.length > 0 && <button type="button" className="back-link" onClick={() => setClusterSelection(null)}><Icon name="arrow" size={14} />전체 보호소 보기</button>}
              {clusterPlaces.length > 0 && <p className="place-map-note">선택한 지역의 보호소를 표시합니다.</p>}
              {visiblePlaces.map(p => <button className="place-row" key={p.id} onClick={() => choose(p.id)}><span><strong>{nameOf(p)}</strong><small>{infoOf(p)?.sido} {infoOf(p)?.sigungu} · {distanceLabel(distanceKm(base, p))}</small></span><b>{countOf(p)}마리</b><Icon name="arrow" size={15} /></button>)}
              {shelterStatus === 'loading' && <p className="place-map-note">{"\ubcf4\ud638\uc13c\ud130 \uc704\uce58\ub97c \ubd88\ub7ec\uc624\ub294 \uc911..."}</p>}
              {shelterStatus === 'error' && <p className="place-map-note">{"\ubcf4\ud638\uc13c\ud130 \uc704\uce58\ub97c \ubd88\ub7ec\uc624\uc9c0 \ubabb\ud588\uc5b4\uc694."}</p>}
              {shelterStatus === 'ready' && lost > 0 && <p className="place-map-note">위치를 모르는 보호소의 {lost}마리는 목록으로 보기에서 볼 수 있어요.</p>}
            </>}
      </aside>
    </div>
  </div>
}
