// Node 22 warns once per process when `node:sqlite` is first loaded
// ("ExperimentalWarning: SQLite is an experimental feature …"). The CLI loads
// it with its command table, so every command printed it, also `create`, which
// opens no database. This drops exactly that warning; every other warning,
// experimental ones included, is printed as before. It must run before the
// engine is imported: the warning is emitted while modules are loaded.
const SQLITE_WARNING = /^SQLite is an experimental feature/;

const emitWarning = process.emitWarning;
process.emitWarning = function quietSqlite(warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type ?? (warning instanceof Error ? warning.name : undefined);
  const message = typeof warning === 'string' ? warning : warning?.message;
  if (type === 'ExperimentalWarning' && typeof message === 'string' && SQLITE_WARNING.test(message)) return;
  return emitWarning.call(this, warning, ...rest);
};
