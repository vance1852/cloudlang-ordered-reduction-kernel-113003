import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("消去示例真实改变精度；有实报缺项。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.notEqual(Math.fround(Math.fround(records.rows.A[0]+records.rows.A[1])+records.rows.A[2]),records.rows.A[0]+records.rows.A[1]+records.rows.A[2]);
  assert.deepEqual(records.events[2].keys,["D"]);
});
