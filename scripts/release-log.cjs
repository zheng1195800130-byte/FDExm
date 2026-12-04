'use strict';

const fs = require('node:fs/promises');
const { recordRelease } = require('../src/core/release-log.cjs');

async function main() {
  const file = process.argv[2];
  if (!file || process.argv.length !== 3) throw new Error('用法：node scripts/release-log.cjs <交付记录 JSON 路径>');
  const input = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  console.log(JSON.stringify(await recordRelease(input)));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
