// A record of a store as a test wants it: every way to read the object whole answers `record` for `key`.

export function answerEdited(store, key, record) {
  const { get, readBounded } = store;
  const body = Buffer.from(JSON.stringify(record));
  const edited = { status: 'ok', body, token: '"edited"', contentType: null };
  store.get = (asked, ...rest) => (asked === key ? Promise.resolve(edited) : get(asked, ...rest));
  if (!readBounded) return;
  store.readBounded = async (asked, ceiling, options = {}) => {
    if (asked !== key) return readBounded(asked, ceiling, options);
    const isTaken = body.length <= ceiling && options.admit?.(body.length) !== false;
    return isTaken ? edited : { status: 'too_large', size: body.length };
  };
}
