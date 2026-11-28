// Node 執行：node --test "tests/*.test.js"
import { test } from 'node:test';
import { cases } from './rail.cases.js';

for (const [name, fn] of cases) test(name, fn);
