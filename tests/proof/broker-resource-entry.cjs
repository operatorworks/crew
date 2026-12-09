'use strict';
require('node:fs').writeSync(2, 'broker-resource-entry\n');
import('./broker-resource-child.mjs').catch(error => { process.stderr.write(String(error.stack) + '\n'); process.exitCode = 1; });
