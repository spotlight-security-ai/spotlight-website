// POST /api/preview/verify: open the report from the emailed link; the first open
// confirms the address and sends the lead to Pipedrive and Slack.
import { getStore } from '@netlify/blobs';
import { createPreviewService, guarded } from '../lib/preview-service.mjs';

export default guarded(async (request, context) => {
  const store = getStore({ name: 'spotlight-website-preview', consistency: 'strong' });
  return createPreviewService({ store }).handleVerify(request, context);
});

export const config = { path: '/api/preview/verify', method: ['POST'] };
