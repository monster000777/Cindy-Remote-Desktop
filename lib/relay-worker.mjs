import { startRelayGateway } from './relay-gateway.mjs';

process.parentPort.once('message', async ({ data }) => {
  try {
    const gateway = await startRelayGateway(data);
    process.parentPort.postMessage(gateway.origin);
  } catch { process.exitCode = 1; }
});
