// POST /api/preview/request: store the report for 24 hours and email a private link.
import { getStore } from '@netlify/blobs';
import { createPreviewService, guarded } from '../lib/preview-service.mjs';

export default guarded(async (request, context) => {
  const store = getStore({ name: 'spotlight-website-preview', consistency: 'strong' });
  return createPreviewService({ store }).handleRequest(request, context);
});

export const config = { path: '/api/preview/request', method: ['POST'] };
