import { check } from './redirects/check.js';
import { list } from './redirects/list.js';
import { review } from './redirects/review.js';
import { test, testBatch } from './redirects/test.js';
import { router } from './trpc.js';

export const redirectsRouter = router({ check, list, review, test, testBatch });
