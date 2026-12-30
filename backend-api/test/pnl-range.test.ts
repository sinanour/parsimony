import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { dateRangeError, isIsoDate, readPnlRange, writePnlRange } from '../../shared/pnl-range';
import { PNL_PERIODS, type PnlRange } from '../../shared/types';

describe('profit and loss range', () => {
  test('only real dates in ISO 8601 format are dates', () => {
    for (const s of ['2026-01-01', '2026-12-31', '2028-02-29', '1999-06-30']) assert.equal(isIsoDate(s), true, s);
    for (const s of ['', '2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-1-1', '2026/01/01', '01-02-2026', '2026-01-01T00:00:00Z', ' 2026-01-01', '2026-01', 'today']) {
      assert.equal(isIsoDate(s), false, s);
    }
  });

  test('a range needs two valid dates, in order', () => {
    assert.equal(dateRangeError('2026-01-01', '2026-03-15'), null);
    assert.equal(dateRangeError('2026-01-01', '2026-01-01'), null, 'a single day');
    assert.match(dateRangeError('', '2026-01-01')!, /start and end/);
    assert.match(dateRangeError('2026-01-01', '')!, /start and end/);
    assert.match(dateRangeError('2026-02-30', '2026-03-15')!, /YYYY-MM-DD/);
    assert.match(dateRangeError('2026-01-01', '2026/03/15')!, /YYYY-MM-DD/);
    assert.match(dateRangeError('2026-03-15', '2026-03-14')!, /before the start/);
  });

  test('the URL is read as a period or as dates', () => {
    assert.equal(readPnlRange({}), 'current-fiscal-year');
    for (const period of PNL_PERIODS) assert.equal(readPnlRange({ period, from: '', to: '' }), period);
    const dates = { startDate: '2026-01-10', endDate: '2026-02-20' };
    assert.deepEqual(readPnlRange({ from: dates.startDate, to: dates.endDate }), dates);
    assert.deepEqual(readPnlRange({ period: 'last-fiscal-year', from: dates.startDate, to: dates.endDate }), dates, 'dates win');
  });

  test('anything invalid in the URL gives the default, including the calendar periods there used to be', () => {
    for (const period of ['current-calendar-year', 'last-calendar-year', 'current-calendar-quarter', 'last-calendar-quarter', 'nonsense', '']) {
      assert.equal(readPnlRange({ period }), 'current-fiscal-year', period);
    }
    for (const [from, to] of [['2026-01-01', ''], ['', '2026-01-01'], ['2026-02-01', '2026-01-01'], ['2026-02-30', '2026-03-01'], ['x', 'y']]) {
      assert.equal(readPnlRange({ from, to }), 'current-fiscal-year', `${from} ${to}`);
      assert.equal(readPnlRange({ period: 'last-fiscal-quarter', from, to }), 'last-fiscal-quarter', `${from} ${to}`);
    }
  });

  test('what is written to the URL reads back the same, and clears what it does not use', () => {
    const ranges: PnlRange[] = [...PNL_PERIODS, { startDate: '2026-01-10', endDate: '2026-02-20' }];
    for (const r of ranges) {
      const written = writePnlRange(r);
      assert.deepEqual(Object.keys(written).sort(), ['from', 'period', 'to']);
      assert.deepEqual(readPnlRange(written), r);
    }
  });
});
