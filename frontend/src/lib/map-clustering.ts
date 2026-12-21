import type { MapMarker } from '@/components/map/KoreaMap'

export type MarkerGroup = {
  marker: MapMarker
  members: MapMarker[]
}

export function clusterMarkers(
  markers: MapMarker[],
  zoom: number,
  enabled: boolean,
  avoidOverlap = false,
): MarkerGroup[] {
  if (!enabled) {
    return markers.map(marker => ({ marker, members: [marker] }))
  }

  const clusterDistance =
    zoom < 10 ? 76 :
    zoom < 13 ? 60 :
    zoom < 16 ? 44 : 36

  const scale = 256 * 2 ** zoom
  const project = (m: MapMarker) => {
    const sin = Math.sin(m.lat * Math.PI / 180)
    return {
      x: (m.lng + 180) / 360 * scale,
      y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
    }
  }

  const groups: MapMarker[][] = []
  const sorted = [...markers].sort((a, b) => a.id.localeCompare(b.id))

  for (const marker of sorted) {
    const p = project(marker)
    const group = groups.find(g => {
      const q = project(g[0])
      return Math.hypot(p.x - q.x, p.y - q.y) <= clusterDistance
    })

    if (group) group.push(marker)
    else groups.push([marker])
  }

  const toGroup = (members: MapMarker[]): MarkerGroup => {
    if (members.length === 1) {
      return { marker: members[0], members }
    }

    const count = members.reduce(
      (sum, m) => sum + (Number(m.label) || 0), 0
    )

    return {
      members,
      marker: {
        id: `cluster:${members[0].id}`,
        lat: members.reduce((n, m) => n + m.lat, 0) / members.length,
        lng: members.reduce((n, m) => n + m.lng, 0) / members.length,
        radius: Math.min(20, 14 + Math.log2(members.length) * 1.5),
        tone: 'forest',
        label: String(count),
        tooltip: `보호소 ${members.length}곳 · ${count}마리`,
      },
    }
  }

  const result = groups.map(toGroup)

  if (!avoidOverlap) return result

  const padding = 8
  let merged = true

  while (merged) {
    merged = false

    outer:
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        const a = result[i].marker
        const b = result[j].marker
        const pa = project(a)
        const pb = project(b)

        const distance = Math.hypot(pa.x - pb.x, pa.y - pb.y)
        const minimum = a.radius + b.radius + padding

        if (distance < minimum) {
          result[i] = toGroup([
            ...result[i].members,
            ...result[j].members,
          ])
          result.splice(j, 1)
          merged = true
          break outer
        }
      }
    }
  }

  return result
}