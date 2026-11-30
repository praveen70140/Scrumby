// Load the shipped artifact in Node, as the extension host does. Source tests alone
// do not catch unresolved requires inside dependencies' UMD wrappers.
const assert = require('node:assert/strict');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return { TreeItem: class TreeItem {} };
  return originalLoad.call(this, request, parent, isMain);
};
try {
  const extension = require('../dist/extension.js');
  assert.equal(typeof extension.activate, 'function');
  assert.equal(typeof extension.deactivate, 'function');
  console.log('Built extension loads successfully in Node.');
} finally {
  Module._load = originalLoad;
}
