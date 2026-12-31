const apply = Reflect.apply

/** Keep the original method even if a script replaces it on the prototype. */
export function captureMethod<K extends PropertyKey, T extends Record<K, (...args: never[]) => unknown>>(
  prototype: T,
  key: K,
) {
  const method = prototype[key]
  return (receiver: T, ...args: Parameters<T[K]>) => apply(method, receiver, args) as ReturnType<T[K]>
}
