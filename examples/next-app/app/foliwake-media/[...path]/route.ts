import { mediaRoute } from '@foliwake/next/routes';
import { isAuthor } from '../../../lib/auth';

export const { GET, HEAD } = mediaRoute({ authorizePreview: isAuthor });
