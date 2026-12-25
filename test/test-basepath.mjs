// Unit test for subpath deployments (for example /tools/gdb/).

import assert from 'node:assert/strict';
import { appBasePath } from '../web/session-bridge.mjs';

const cases = [
  ['/web/debugger.html', ''],
  ['/tools/gdb/web/debugger.html', '/tools/gdb'],
  ['/tools/gdb/web/', '/tools/gdb'],
  ['/tools/gdb/', '/tools/gdb'],
  ['/', ''],
  ['/a/web/tools/gdb/web/debugger.html', '/a/web/tools/gdb'],
];

for (const [pathname, expected] of cases) {
  assert.equal(appBasePath(pathname), expected, `base path for ${pathname}`);
}

console.log('PASS base-path test');
