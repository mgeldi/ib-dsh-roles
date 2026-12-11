export function createRouteKeyRegistry(baseKeys) {
  const contributions = new Set();
  const modelKeys = (exclude) => {
    const merged = new Map(baseKeys());
    for (const bindings of contributions) {
      if (bindings === exclude) continue;
      for (const [provider, key] of bindings) {
        if (merged.has(provider)) throw new Error(`Hermes route collision: ${provider}`);
        merged.set(provider, key);
      }
    }
    return merged;
  };
  return Object.freeze({
    modelKeys,
    register(entries) {
      let bindings;
      let disposed = false;
      const replace = entries => {
        if (disposed) throw new Error('Hermes route contribution is disposed');
        const next = new Map(entries);
        const current = modelKeys(bindings);
        for (const [provider, key] of next) {
          if (typeof provider !== 'string' || !provider || typeof key !== 'string' || !key)
            throw new Error('Invalid Hermes route binding');
          if (current.has(provider)) throw new Error(`Hermes route collision: ${provider}`);
        }
        // Validation completes before the synchronous table replacement.
        contributions.delete(bindings); contributions.add(next); bindings = next;
      };
      replace(entries);
      const remove = () => { if (disposed) return; disposed = true; contributions.delete(bindings); };
      remove.replace = replace;
      return remove;
    },
  });
}
