import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

/** Run Vite's production build of `checkout` into `outDir`, in its own process: NODE_ENV decides a production
 *  build, and the build must not see the bench's. Without analytics: a PostHog key from the shell or an .env file
 *  would send session replays of the canvases out through the server's relay, and cost time in every run. */
export function viteBuild(checkout: string, outDir: string): void {
  // The reference borrows node_modules, so its install hook never generated these imports.
  // Use the checkout's own script. Older references do not have one.
  const register = path.join(checkout, 'scripts', 'register-addons.mjs')
  if (existsSync(register)) execFileSync(process.execPath, [register], { cwd: checkout })
  execFileSync(
    process.execPath,
    [path.join(checkout, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', outDir, '--emptyOutDir'],
    {
      cwd: checkout,
      env: { ...process.env, NODE_ENV: 'production', VITE_POSTHOG_KEY: '' },
      /* its output only when it fails: execFileSync throws with it */
      stdio: 'pipe',
    },
  )
}
