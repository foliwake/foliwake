// Google Drive v3 constants shared by the Google connectors: the files endpoint, the MIME types the
// connectors tell apart, and the form of a Drive file ID.

export const DRIVE_FILES = 'https://www.googleapis.com/drive/v3/files';
export const FOLDER_MIME = 'application/vnd.google-apps.folder';
export const DOC_MIME = 'application/vnd.google-apps.document';
export const SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
/** Google-native (Docs editors and other Workspace) types share this prefix; they have no bytes to download. */
export const GOOGLE_APPS_PREFIX = 'application/vnd.google-apps.';
/** Drive file IDs: URL-safe base64 alphabet (safe to put between quotes in a files.list query). */
export const DRIVE_ID = /^[A-Za-z0-9_-]{10,200}$/;
