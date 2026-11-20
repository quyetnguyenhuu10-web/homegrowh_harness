import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeSweepLineFragments, sweepLineKeyframes } from '../dist/presentation/chat_container/sweep_line_path.shared_leaf.js'

test('wrapped text fragments become visual lines while keeping their actual left and right edges', () => {
  const lines = mergeSweepLineFragments([
    { left: 40, right: 80, top: 0, height: 18 },
    { left: 8, right: 39, top: 0.5, height: 17 },
    { left: 8, right: 140, top: 24, height: 18 },
    { left: 8, right: 12, top: 50, height: 17 },
    { left: 8, right: 8, top: 30, height: 18 }, // empty rectangle
  ])
  assert.deepEqual(lines, [
    { left: 8, right: 80, top: 0, height: 18 },
    { left: 8, right: 140, top: 24, height: 18 },
    { left: 8, right: 12, top: 50, height: 17 },
  ])
})

test('gradient follows each wrapped line in order with a jump only between baselines', () => {
  const lines = [
    { left: 3, right: 103, top: 2, height: 17 },
    { left: 3, right: 53, top: 25, height: 17 },
  ]
  const frames = sweepLineKeyframes(lines, 20)
  assert.deepEqual(frames, [
    { offset: 0, backgroundPosition: '-17px 2px, 0 0' },
    { offset: 120 / 190, backgroundPosition: '103px 2px, 0 0' },
    { offset: 120 / 190, backgroundPosition: '-17px 25px, 0 0' },
    { offset: 1, backgroundPosition: '53px 25px, 0 0' },
  ])
  assert.equal(sweepLineKeyframes([], 20).length, 0)
  assert.equal(sweepLineKeyframes(lines, 0).length, 0)
})
