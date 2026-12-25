// Minimal stand-in for @deepseek-ai/schemastery, enough for Config declarations.
function schema() {
  const node = {
    default: () => node,
    min: () => node,
    max: () => node,
    description: () => node,
    volatile: () => node,
    required: () => node,
  }
  return node
}

const z = {
  object: () => schema(),
  array: () => schema(),
  string: () => schema(),
  number: () => schema(),
  boolean: () => schema(),
  any: () => schema(),
  union: () => schema(),
  const: () => schema(),
}

export default z
