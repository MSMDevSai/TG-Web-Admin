import { ingest } from '../lib/ingest.js';
import { guarded } from '../lib/errors.js';

export default guarded('handlers/business_message', async function (msg) { await ingest(msg); });
