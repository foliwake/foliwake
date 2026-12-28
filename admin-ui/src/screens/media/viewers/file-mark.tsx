// The viewer of a kind that has none of its own: a mark with the type. Nothing is asked of the server.
import { FileMark } from '../Thumb';
import type { FileViewer } from './viewer';

export const fileMark: FileViewer = {
  Details: ({ version }) => <FileMark version={version} className="h-24 w-full rounded-lg" />,
  Version: ({ version }) => <FileMark version={version} className="h-11 w-16 shrink-0 rounded-md" />,
  versionPlace: 'before',
  note: null,
};
