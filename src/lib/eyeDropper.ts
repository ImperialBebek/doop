type EyeDropperCtor = new () => { open(): Promise<{ sRGBHex: string }> }

export function eyeDropper() {
  if (typeof window === 'undefined') return
  const { EyeDropper } = window as { EyeDropper?: EyeDropperCtor }
  return typeof EyeDropper === 'function' ? EyeDropper : undefined
}
