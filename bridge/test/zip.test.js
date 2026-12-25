// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zipFiles } from '../../src/doc/zip.js';

test('Python opens the ZIP and gets every name, byte and date back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boardlab-zip-'));
  try {
    const files = [
      { name: 'kort-å-F_Cu.gtl', text: 'G04 å*\nM02*\n' },
      { name: 'big.drl', text: 'X1.0Y2.0\r\n'.repeat(20_000) },
      { name: 'empty.gm1', text: '' },
    ];
    const file = path.join(dir, 'a.zip');
    fs.writeFileSync(file, zipFiles(files, new Date(2026, 11, 25, 15, 4, 58)));
    const read = JSON.parse(execFileSync('python3', ['-I', '-c', `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps([[i.filename, z.read(i).decode(), i.date_time, i.create_system, oct(i.external_attr >> 16)] for i in z.infolist()]))`, file], { encoding: 'utf8' }));
    assert.deepEqual(read, files.map(f => [f.name, f.text, [2026, 12, 25, 15, 4, 58], 3, '0o100644']));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
