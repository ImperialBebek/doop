type FrameThread = typeof import('../../server/canvas/frames/frameThread.ts')

/** `server/canvas/frames/frameThread.ts` with the jobs of a frame change (`frameChange/worker.ts`) run on the test's
 *  own thread, on a copy of their input as a worker gets: for a test that owns the clock, the random bytes or a module
 *  they use, none of which reach a worker. */
export function frameJobsHere(real: FrameThread): FrameThread {
  const frameThread: FrameThread['frameThread'] = <Input, Reply>(url: URL) => {
    if (!url.pathname.endsWith('/frameChange/worker.ts')) return real.frameThread<Input, Reply>(url)
    return async (task: Input) => {
      const { default: run } = await import('../../server/canvas/frames/frameChange/worker.ts')
      return run(structuredClone(task) as Parameters<typeof run>[0]) as Reply
    }
  }
  return { ...real, frameThread }
}
