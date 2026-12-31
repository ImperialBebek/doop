import { expect, it } from 'vitest'

import { parseColor } from '../src/lib/colorModel'

it('reads CSS alpha across short hex, percentage RGB and HSL turns', () => {
  expect(parseColor('#f008')).toEqual({ r: 255, g: 0, b: 0, a: 0.533 })
  expect(parseColor('rgb(10 20 30 / 50%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 })
  expect(parseColor('hsl(.5turn, 100%, 50%)')).toEqual({ r: 0, g: 255, b: 255, a: 1 })
})

it('distinguishes transparent from invalid color input', () => {
  expect(parseColor('transparent')?.a).toBe(0)
  expect(parseColor('#12')).toBeNull()
  expect(parseColor('rgb(a, b, c)')).toBeNull()
})
