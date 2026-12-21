import test from 'node:test'
import assert from 'node:assert/strict'
import { clusterMarkers } from '../src/lib/map-clustering.ts'

const marker = (id, x, count = 10, radius = 24, zoom = 13) => ({
  id,
  lat: 37.5,
  lng: 127 + x * 360 / (256 * 2 ** zoom),
  radius,
  tone: 'forest',
  label: String(count),
  tooltip: id,
})

const total = groups =>
  groups.reduce((sum, g) => sum + Number(g.marker.label), 0)

test('disabled clustering preserves individual markers', () => {
  const markers = [marker('a', 0), marker('b', 0)]
  assert.equal(clusterMarkers(markers, 13, false, true).length, 2)
})

test('identical coordinates are clustered', () => {
  const markers = [marker('a', 0), marker('b', 0)]
  assert.equal(clusterMarkers(markers, 13, true, true).length, 1)
})

test('legacy clustering remains unchanged', () => {
  const markers = [marker('a', 0), marker('b', 50)]
  assert.equal(clusterMarkers(markers, 13, true).length, 2)
})

test('large overlapping markers are merged', () => {
  const markers = [marker('a', 0), marker('b', 50)]
  assert.equal(clusterMarkers(markers, 13, true, true).length, 1)
})

test('distant markers remain separate', () => {
  const markers = [marker('a', 0), marker('b', 200)]
  assert.equal(clusterMarkers(markers, 13, true, true).length, 2)
})

test('animal count is preserved', () => {
  const markers = [
    marker('a', 0, 20),
    marker('b', 30, 15),
    marker('c', 60, 25),
  ]
  assert.equal(total(clusterMarkers(markers, 13, true, true)), 60)
})

test('all original member ids are preserved', () => {
  const markers = [
    marker('a', 0),
    marker('b', 30),
    marker('c', 60),
  ]
  const groups = clusterMarkers(markers, 13, true, true)
  assert.deepEqual(
    groups.flatMap(g => g.members.map(m => m.id)).sort(),
    ['a', 'b', 'c'],
  )
})

test('zooming in separates nearby markers', () => {
  const markers = [marker('a', 0), marker('b', 50)]
  assert.equal(clusterMarkers(markers, 13, true, true).length, 1)
  assert.equal(clusterMarkers(markers, 16, true, true).length, 2)
})

test('empty input returns empty output', () => {
  assert.deepEqual(clusterMarkers([], 13, true, true), [])
})

test('original input is not mutated', () => {
  const markers = [marker('b', 0), marker('a', 30)]
  const before = structuredClone(markers)
  clusterMarkers(markers, 13, true, true)
  assert.deepEqual(markers, before)
})

test('repeated merging removes remaining overlaps', () => {
  const markers = [
    marker('a', 0),
    marker('b', 30),
    marker('c', 60),
  ]
  assert.equal(clusterMarkers(markers, 13, true, true).length, 1)
})

test('final marker groups maintain minimum spacing', () => {
  const markers = Array.from({ length: 100 }, (_, i) =>
    marker(String(i).padStart(3, '0'), i * 17)
  )

  const groups = clusterMarkers(markers, 13, true, true)
  const scale = 256 * 2 ** 13

  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const a = groups[i].marker
      const b = groups[j].marker
      const distance = Math.abs(a.lng - b.lng) * scale / 360
      assert.ok(distance >= a.radius + b.radius + 8 - 0.0001)
    }
  }

  assert.equal(total(groups), 1000)
})
