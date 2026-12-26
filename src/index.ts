import { NextcloudCookbookClient } from './nextcloud-client.js';
import { createApp } from './server.js';

const { NEXTCLOUD_URL, NEXTCLOUD_USERNAME, NEXTCLOUD_PASSWORD } = process.env;

if (!NEXTCLOUD_URL || !NEXTCLOUD_USERNAME || !NEXTCLOUD_PASSWORD) {
  console.error('Set NEXTCLOUD_URL, NEXTCLOUD_USERNAME, and NEXTCLOUD_PASSWORD.');
  process.exit(1);
}

let client: NextcloudCookbookClient;
try {
  client = new NextcloudCookbookClient(NEXTCLOUD_URL, NEXTCLOUD_USERNAME, NEXTCLOUD_PASSWORD);
} catch {
  console.error('NEXTCLOUD_URL must be an HTTP(S) base URL without credentials, a query, or a fragment.');
  process.exit(1);
}

const server = createApp(client).listen(3000, '0.0.0.0', () => {
  console.log('Nextcloud Cookbook MCP listening on port 3000.');
});

server.on('error', () => {
  console.error('Could not start the Nextcloud Cookbook MCP listener.');
  process.exit(1);
});
