import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {humanizeError} from '../public/ux-guard.js';

// Opening an order calls notice('') to clear old messages. It must not show a generic error.
test('notice("") clears the message instead of showing a generic error',()=>{
 const src=fs.readFileSync('public/app.js','utf8');
 const line=src.split('\n').find(l=>l.startsWith('function notice('));
 const node={textContent:'old',className:''};
 const notice=new Function('$','humanizeError','return '+line.replace(/^function notice/,'function'))(()=>node,humanizeError);
 notice('');
 assert.equal(node.textContent,'');
 notice('Đơn đã được người khác xử lý.');
 assert.equal(node.textContent,'Đơn đã được người khác xử lý.');
 notice('Đã lưu.',true);
 assert.equal(node.textContent,'Đã lưu.');assert.equal(node.className,'notice ok');
});
