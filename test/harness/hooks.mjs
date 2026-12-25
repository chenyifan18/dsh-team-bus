const STUBS = {
  '@deepseek-ai/dsh-tools': new URL('./stub-dsh-tools.mjs', import.meta.url).href,
  '@deepseek-ai/schemastery': new URL('./stub-schemastery.mjs', import.meta.url).href,
}

export function resolve(specifier, context, nextResolve) {
  if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
    return { url: STUBS[specifier], shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
