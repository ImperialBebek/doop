import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import './lib/posthog'
import { App } from './App'
import { initDesktopShell } from './lib/desktop'
import { TooltipProvider } from './components/ui/tooltip'
import { ErrorBoundary } from './components/ui/error-boundary'
import { UpdateCard } from './components/UpdateCard'
import { initTheme } from './lib/theme'
import { initLocale } from './lib/i18n'
import { createQueryClient } from './lib/queries'
import { installTranslateGuard } from './lib/translateGuard'
import './styles.css'

installTranslateGuard()
initDesktopShell()
initTheme()
const queryClient = createQueryClient()

/* `bun run local`'s sign-in link (src/lib/localSignIn.ts), redeemed before the app asks who is signed in. Only a
   dev server or a build made with VITE_LOCAL_SIGN_IN=true (`bun run local up --prod`) has it: in any other build
   the condition is false at build time, and the module is left out of the bundle. */
const localSignIn =
  import.meta.env.DEV || import.meta.env.VITE_LOCAL_SIGN_IN === 'true'
    ? import('./lib/localSignIn')
        .then((module) => module.redeemLocalSignIn())
        /* the app opens whatever came of it, signed out at worst */
        .catch(() => undefined)
    : undefined

/* the language is settled first, so the first paint already speaks it */
void Promise.all([initLocale(), localSignIn]).then(() =>
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          {/* the last resort: a failure no inner boundary caught */}
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
          <UpdateCard />
        </TooltipProvider>
      </QueryClientProvider>
    </React.StrictMode>,
  ),
)
