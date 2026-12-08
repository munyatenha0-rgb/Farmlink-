// Runs the fake Google + fake email services on their own (used by the browser test, test/e2e.py).
import { startFakes } from './helpers.mjs';
await startFakes();
console.log('fakes up on 8799');
setInterval(() => {}, 1 << 30);
