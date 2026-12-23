// Budgets for calls to other services, which keep them inside their free plans
// and rate limits. Each service has one for everyone together. Smaller ones per
// visitor make sure nobody uses up the shared one alone.
//
// It's all in memory, which works because one instance serves everyone.

// How often to forget visitors who haven't been around
let sweepEvery = 60 * 1000;

// How often to say in the logs that a budget has run out
let warnEvery = 60 * 1000;

// Refills steadily at the rate per second, up to the burst, so short bursts go
// through while the average stays at the rate. With a name it logs when it runs
// out.
export function createBudget({ rate, burst = rate, name, now = Date.now }) {
  let share = 1;
  let left = burst;
  let updated = now();
  let warned = -Infinity;

  // Never so small that a single call can't fit
  function size() {
    return Math.max(1, burst * share);
  }

  function refill() {
    let time = now();
    left = Math.min(size(), left + (time - updated) / 1000 * rate * share);
    updated = time;
  }

  // Whether there was enough left. Nothing is taken when there wasn't.
  function take(cost = 1) {
    refill();

    if (left >= cost) {
      left -= cost;
      return true;
    }

    if (name && now() - warned >= warnEvery) {
      warned = now();
      console.warn(`Descent is over its ${name} budget`);
    }

    return false;
  }

  function full() {
    refill();
    return left >= size();
  }

  // Shrinks the rate and the burst to a share of themselves, for a service
  // that's asked for less
  function scale(to) {
    refill();
    share = to;
    left = Math.min(size(), left);
  }

  return { take, full, scale };
}

// The same budget for each visitor. Without knowing who's asking there's no
// limit here, only the shared one.
export function createVisitorBudgets({ rate, burst, now = Date.now }) {
  let budgets = new Map();
  let swept = now();

  // A full budget is the same as a new one, so there's no reason to keep it
  function sweep() {
    if (now() - swept < sweepEvery)
      return;

    swept = now();

    for (let [visitor, budget] of budgets)
      if (budget.full())
        budgets.delete(visitor);
  }

  function take(visitor, cost = 1) {
    if (!visitor)
      return true;

    sweep();

    if (!budgets.has(visitor))
      budgets.set(visitor, createBudget({ rate, burst, now }));

    return budgets.get(visitor).take(cost);
  }

  return { take, size: () => budgets.size };
}

// Lets each visitor have a few different things at once. A thing keeps its
// place until it hasn't been asked for in a while.
export function createVisitorPlaces({ limit, keepFor, now = Date.now }) {
  let visitors = new Map();
  let swept = now();

  function dropOld(things) {
    for (let [thing, asked] of things)
      if (now() - asked > keepFor)
        things.delete(thing);
  }

  function sweep() {
    if (now() - swept < sweepEvery)
      return;

    swept = now();

    for (let [visitor, things] of visitors) {
      dropOld(things);

      if (!things.size)
        visitors.delete(visitor);
    }
  }

  // Whether the thing has a place, taking a free one if it needs to
  function claim(visitor, thing) {
    if (!visitor)
      return true;

    sweep();

    let things = visitors.get(visitor) || new Map();
    dropOld(things);

    if (!things.has(thing) && things.size >= limit)
      return false;

    things.set(thing, now());
    visitors.set(visitor, things);

    return true;
  }

  return { claim, size: () => visitors.size };
}

// Who a request comes from, as far as limits go. Cloudflare sets this header
// itself, and App Engine's firewall only lets Cloudflare in, so it can be
// trusted there. Anywhere else it's usually missing, and an address wouldn't
// help, since behind another proxy everyone has the same one.
//
// One IPv6 connection gets at least a /64, so the first half stands for it.
export function visitorKey(address) {
  if (typeof address !== 'string' || !address)
    return undefined;

  if (!address.includes(':'))
    return address;

  // An IPv4 address written as IPv6
  if (address.includes('.'))
    return address.slice(address.lastIndexOf(':') + 1);

  // Fill in the zeros that :: stands for
  let [start, end] = address.toLowerCase().split('::');
  let groups = start ? start.split(':') : [];

  if (end !== undefined) {
    let last = end ? end.split(':') : [];
    let missing = Math.max(0, 8 - groups.length - last.length);

    groups = [...groups, ...Array(missing).fill('0'), ...last];
  }

  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '')).join(':');
}
