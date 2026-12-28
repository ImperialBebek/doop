/* The in-process tests import server modules, which start the Glassray SDK
   (server/agents/glassray.ts) at import. A key exported in a developer's shell would
   make a test run send real signals, so blank it before anything is imported;
   with no key every signal() quietly does nothing. The spawned-server tests
   blank it again for their child process (tests/harness.ts). */
process.env.GLASSRAY_API_KEY = ''
process.env.GLASSRAY_ENDPOINT = ''

/* Node 22+ defines a `localStorage` global that stays undefined unless the
   process starts with --localstorage-file, and happy-dom does not replace it.
   Give browser modules a working in-memory Storage so they behave as in a
   browser; each test file gets a fresh one. */
function memoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear: () => data.clear(),
    getItem: (key) => data.get(key) ?? null,
    key: (index) => [...data.keys()][index] ?? null,
    removeItem: (key) => void data.delete(key),
    setItem: (key, value) => void data.set(key, String(value)),
  }
}
for (const name of ['localStorage', 'sessionStorage'] as const) {
  if (typeof (globalThis as Record<string, unknown>)[name]?.constructor !== 'function') {
    Object.defineProperty(globalThis, name, { value: memoryStorage(), configurable: true, writable: true })
  }
}
