// GET /api/preview/status: tells the preview page whether the email form can be offered.
import { createPreviewService } from '../lib/preview-service.mjs';

export default async request => createPreviewService({ store: null }).handleStatus(request);

export const config = { path: '/api/preview/status', method: ['GET'] };
