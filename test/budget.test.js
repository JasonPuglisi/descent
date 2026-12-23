import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBudget, createVisitorBudgets, createVisitorPlaces, visitorKey } from '../lib/budget.js';

function clock() {
  let time = 0;

  return { now: () => time, pass: seconds => { time += seconds * 1000; } };
}

describe('createBudget', () => {
  it('allows a burst, then refills at the rate', () => {
    let { now, pass } = clock();
    let budget = createBudget({ rate: 0.5, burst: 3, now });
    let taken = () => Array.from({ length: 10 }, () => budget.take()).filter(Boolean).length;

    assert.equal(taken(), 3);
    pass(4);
    assert.equal(taken(), 2);
    pass(3600);
    assert.equal(taken(), 3);
  });

  it('takes nothing when there isn\'t enough', () => {
    let { now } = clock();
    let budget = createBudget({ rate: 1, burst: 3, now });

    assert.equal(budget.take(2), true);
    assert.equal(budget.take(2), false);
    assert.equal(budget.take(1), true);
  });

  it('scales down, and back up without a free burst', () => {
    let { now, pass } = clock();
    let budget = createBudget({ rate: 4, burst: 8, now });
    let taken = () => Array.from({ length: 20 }, () => budget.take()).filter(Boolean).length;

    budget.scale(1 / 2);
    assert.equal(taken(), 4);
    pass(1);
    assert.equal(taken(), 2);

    budget.scale(1);
    assert.equal(taken(), 0);
    pass(1);
    assert.equal(taken(), 4);

    // Always room for one call
    budget.scale(1 / 100);
    pass(100);
    assert.equal(taken(), 1);
  });

  it('logs running out at most once a minute', t => {
    let { now, pass } = clock();
    let warn = t.mock.method(console, 'warn', () => {});
    let budget = createBudget({ rate: 0.001, burst: 1, name: 'Test', now });

    for (let i = 0; i < 50; i++)
      budget.take();

    assert.equal(warn.mock.callCount(), 1);
    pass(60);
    budget.take();
    assert.equal(warn.mock.callCount(), 2);
  });
});

describe('createVisitorBudgets', () => {
  it('keeps visitors apart', () => {
    let { now } = clock();
    let budgets = createVisitorBudgets({ rate: 1, burst: 2, now });

    assert.deepEqual([1, 2, 3].map(() => budgets.take('a')), [true, true, false]);
    assert.equal(budgets.take('b'), true);
  });

  it('doesn\'t limit a visitor it can\'t tell apart', () => {
    let budgets = createVisitorBudgets({ rate: 1, burst: 1, now: () => 0 });

    assert.ok(Array.from({ length: 20 }, () => budgets.take(undefined)).every(Boolean));
    assert.equal(budgets.size(), 0);
  });

  it('forgets visitors once their budget is full again', () => {
    let { now, pass } = clock();
    let budgets = createVisitorBudgets({ rate: 1, burst: 5, now });

    for (let i = 0; i < 1000; i++)
      budgets.take(`visitor ${i}`);

    pass(61);
    budgets.take('new');
    assert.equal(budgets.size(), 1);
  });
});

describe('createVisitorPlaces', () => {
  it('holds a visitor to a few things until one has gone unused', () => {
    let { now, pass } = clock();
    let places = createVisitorPlaces({ limit: 2, keepFor: 60000, now });

    assert.equal(places.claim('a', 'one'), true);
    pass(30);
    assert.equal(places.claim('a', 'two'), true);
    assert.equal(places.claim('a', 'three'), false);
    assert.equal(places.claim('a', 'two'), true);
    assert.equal(places.claim('b', 'three'), true);

    pass(31);
    assert.equal(places.claim('a', 'three'), true);
    assert.equal(places.claim('a', 'one'), false);
  });

  it('forgets visitors who have gone', () => {
    let { now, pass } = clock();
    let places = createVisitorPlaces({ limit: 2, keepFor: 60000, now });

    for (let i = 0; i < 1000; i++)
      places.claim(`visitor ${i}`, 'one');

    pass(61);
    places.claim('new', 'one');
    assert.equal(places.size(), 1);
  });
});

describe('visitorKey', () => {
  it('uses a whole IPv4 address', () => {
    assert.equal(visitorKey('203.0.113.7'), '203.0.113.7');
    assert.equal(visitorKey('::ffff:203.0.113.7'), '203.0.113.7');
  });

  it('counts one IPv6 network as one visitor, however it\'s written', () => {
    assert.equal(visitorKey('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2');
    assert.equal(visitorKey('2001:DB8:0001:2::9'), '2001:db8:1:2');
    assert.equal(visitorKey('2001:db8::1'), '2001:db8:0:0');
    assert.equal(visitorKey('::1'), '0:0:0:0');
    assert.notEqual(visitorKey('2001:db8:1:3::1'), visitorKey('2001:db8:1:2::1'));
  });

  it('is nothing without an address', () => {
    assert.equal(visitorKey(undefined), undefined);
    assert.equal(visitorKey(''), undefined);
  });
});
