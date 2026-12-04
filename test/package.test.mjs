import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as api from '../index.mjs';
test('public package source and dependency boundary',()=>{const result=api.emitSemanticInk(api.raise('export function f(){return 1+2;}',{dialect:'javascript'}));assert.ok(result.source.includes('machine.ink'));assert.ok(result.program.names.includes('WeakMap'));});
