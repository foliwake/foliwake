// Resolve hook for test/admin-ui/ts-source.js: inside admin-ui/src, `@/x` is admin-ui/src/x and an import
// without an extension is the `.ts` file of that name (a `.tsx` module cannot run in node and is not tried).
const SRC = new URL('../../admin-ui/src/', import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (!context.parentURL?.startsWith(SRC)) return next(specifier, context);
  const target = specifier.startsWith('@/') ? SRC + specifier.slice(2) : specifier;
  const relative = target.startsWith('.') || target.startsWith(SRC);
  if (relative && !/\.[cm]?[jt]sx?$/.test(target)) return next(`${target}.ts`, context);
  return next(target, context);
}
