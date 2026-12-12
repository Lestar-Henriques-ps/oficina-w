import { createApp } from '../server/main.mjs';
import { createCloudHandler } from '../server/cloud-runtime.mjs';

// Express and Multer consume the request stream, including multipart uploads.
export const config = { api: { bodyParser: false } };
export default createCloudHandler(createApp);
