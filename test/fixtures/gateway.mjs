import { createApp } from '../../src/server.js';
import { createAI } from '../../src/ai.js';

const { TEST_GATEWAY_OPTIONS } = process.env;
const { providerUrl, ...options } = JSON.parse(TEST_GATEWAY_OPTIONS);
const ai = providerUrl ? createAI({ baseUrl: providerUrl, model: 'fixture' }) : undefined;
const app = await createApp({ intervalMs: 0, seed: false, random: () => 0.5, ...options, ai });
app.server.listen(0, '127.0.0.1', () => process.send({ port: app.server.address().port }));
process.on('message', async message => {
  if (message.action === 'close') {
    await app.close();
    process.exit(0);
  }
  try {
    process.send({ request: message.request, ball: await app.deliver(message.delivery) });
  } catch (error) {
    process.send({ request: message.request, error: error.message });
  }
});
