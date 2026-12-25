'use strict';

// 让 `node --test tests/`（显式目录参数）在 Node 24 上也能发现并运行全部测试文件。
const fs = require('node:fs');
const path = require('node:path');

for (const name of fs.readdirSync(__dirname).sort()) {
  if (name.endsWith('.test.mjs')) {
    require(path.join(__dirname, name));
  }
}
