// Every 10 minutes: delete reports older than 24 hours, delete old rate-limit counters,
// and retry Pipedrive or Slack deliveries that failed. Runs only on the published deploy.
import { getStore } from '@netlify/blobs';
import { createPreviewService } from '../lib/preview-service.mjs';

export default async () => {
  const store = getStore({ name: 'spotlight-website-preview', consistency: 'strong' });
  await createPreviewService({ store }).maintain();
};

export const config = { schedule: '*/10 * * * *' };
