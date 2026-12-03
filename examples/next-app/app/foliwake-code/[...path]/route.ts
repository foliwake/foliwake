import { codeRoute } from '@foliwake/next/routes';
import { isAuthor } from '../../../lib/auth';

// Same-origin code proxy: blocks load from here, so the CSP needs no Foliwake host.
export const { GET, HEAD } = codeRoute({ authorizePreview: isAuthor });
