import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cleanOrderNumber, finishNote, pesos, stepHelp } from '../admin/manual-finish.ts';

describe('manual finish copy', () => {
  it('MF-06 keeps digits only, 5 to 20', () => {
    assert.equal(cleanOrderNumber(' #12.345-678 '), '12345678');
    for (const bad of ['', '1234', '12345a', '1'.repeat(21), null, 12345]) assert.equal(cleanOrderNumber(bad), null);
  });

  it('every step a job can stop at has its own instruction', () => {
    const todos = ['login', 'delivery', 'empty_cart', 'shop', 'checkout', 'payment'].map((step) => stepHelp(step).todo);
    assert.equal(new Set(todos).size, 6);
    assert.equal(todos.includes(stepHelp(null).todo), false);
  });

  it('every state the sandbox sends has its own sentence', () => {
    const states = ['checking', 'placed', 'not_found', 'orders_unread', 'cart_full', 'cart_unread', 'open_screen', 'used', 'journal_off'];
    assert.equal(new Set(states.map(finishNote)).size, states.length);
    assert.equal(finishNote(null), null);
    assert.equal(states.map(finishNote).includes(finishNote('something_new')), false);
  });

  it('writes pesos', () => {
    assert.match(pesos(347_400), /3\.474,00/);
  });
});
