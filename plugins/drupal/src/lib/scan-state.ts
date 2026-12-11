// One scan of a drupal session: its scope, the members listed so far per language, and whether every
// language was listed (pages are read only after that; links resolve against these members).
import type { ScanScope } from 'foliwake/plugin-api';

import type { Member } from './members.js';

export type ScanState = { scope: ScanScope; members: Map<string, Member[]>; complete: boolean };
