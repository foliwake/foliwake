// Media keys are shared by both channels (no-copy, releases contract §2): a preview entry lists
// `media/<sha256>.<ext>` as a live entry does. Entries of previews written before that list
// `preview/media/<sha256>.<ext>`; such keys stay valid and readable, and nothing new is written there.
// Bodies, Markdown and records keep the channel prefix (KeyPrefix, records.ts).
const SHARED_MEDIA_KEY = /^media\/[0-9a-f]{64}\.[a-z0-9]+$/;

/** Whether `key` is a shared media key `media/<sha256>.<ext>` (never a `preview/` key). */
export const isSharedMediaKey = (key: string): boolean => SHARED_MEDIA_KEY.test(key);
