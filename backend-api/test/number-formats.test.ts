import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_AMOUNT_LENGTH, numberFormatError, numberFormatExamples, numberFormatLiterals, readAmount } from '../../shared/number-format';

describe('Excel number formats', () => {
  test('one section: negative amounts have a leading "-"', () => {
    assert.equal(readAmount('1,234.56', '#,##0.00'), 1234.56);
    assert.equal(readAmount('1234.56', '#,##0.00'), 1234.56, 'thousands separators are optional');
    assert.equal(readAmount('-1,234.56', '#,##0.00'), -1234.56);
    assert.equal(readAmount('- 5.00', '0.00'), -5);
    assert.equal(readAmount('-0.00', '0.00'), 0);
    assert.equal(readAmount('  5.00  ', '0.00'), 5, 'cells are trimmed');
    assert.equal(readAmount('', '0.00'), null);
    assert.equal(readAmount('abc', '0.00'), null);
    assert.equal(readAmount('1,23.00', '#,##0.00'), null, 'separators must group thousands');
  });

  test('negative sections: parentheses, CR, a trailing minus', () => {
    const cr = '0.00;0.00 "CR"';
    assert.equal(readAmount('28.30 CR', cr), -28.3);
    assert.equal(readAmount('28.30CR', cr), -28.3, 'a space matches any spaces, or none');
    assert.equal(readAmount('28.30   cr', cr), -28.3, 'text ignores case');
    assert.equal(readAmount('5.01', cr), 5.01);
    assert.equal(readAmount('-5.01', cr), null, 'with a negative section, there is no "-"');
    assert.equal(readAmount('28.30 CR', '0.00;0.00 \\C\\R'), -28.3, 'escaped characters');
    assert.equal(readAmount('(1,234.56)', '#,##0.00;(#,##0.00)'), -1234.56);
    assert.equal(readAmount('28.30-', '0.00;0.00-'), -28.3);
    assert.equal(readAmount('5.01 DR', '0.00 "DR";0.00 "CR"'), 5.01);
    assert.equal(readAmount('5.01', '0.00 "DR";0.00 "CR"'), null);
    assert.equal(readAmount('(5.00)', '[Black]0.00;[Red](0.00)'), -5, 'colours are ignored');
    assert.equal(readAmount('€5.00', '[$€-x-euro2]0.00'), 5, '[$…] is literal text');
  });

  test('mandatory and optional digits', () => {
    assert.equal(readAmount('5.0', '0.00'), null, '0 is a digit always shown');
    assert.equal(readAmount('5.000', '0.00'), null);
    assert.equal(readAmount('5.0', '0.0#'), 5);
    assert.equal(readAmount('5.05', '0.0#'), 5.05);
    assert.equal(readAmount('.50', '#.00'), 0.5, 'no integer digit is needed with #');
    assert.equal(readAmount('.50', '0.00'), null);
    assert.equal(readAmount('5', '#.##'), 5);
    assert.equal(readAmount('5.', '#.##'), 5, 'Excel shows 5 in #.## as "5."');
    assert.equal(readAmount('.', '#.##'), null, 'a number has at least one digit');
    assert.equal(readAmount('05', '00'), 5);
    assert.equal(readAmount('5', '00'), null);
    assert.equal(readAmount('1,234', '#,##0'), 1234);
    assert.equal(readAmount('1,234.5', '#,##0'), null, 'no decimal point in the format: integers only');
    assert.equal(readAmount('12.345', 'General'), 12.345);
    assert.equal(readAmount('-12', 'General'), -12);
  });

  test('the zero section reads only zero, and the text section is ignored', () => {
    const accounting = '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)';
    assert.equal(readAmount('1,234.56', accounting), 1234.56);
    assert.equal(readAmount('(1,234.56)', accounting), -1234.56);
    assert.equal(readAmount('-', accounting), 0);
    assert.equal(readAmount('- 5', accounting), null);
    assert.equal(readAmount('-5.00', accounting), null);
    assert.equal(readAmount('nil', '0.00;(0.00);"nil"'), 0);
  });

  test('formats that can’t be read back are refused, saying why', () => {
    assert.equal(numberFormatError('#,##0.00;(#,##0.00)'), undefined);
    assert.match(numberFormatError('')!, /Enter a number format/);
    assert.match(numberFormatError('0'.repeat(101))!, /At most 100/);
    assert.match(numberFormatError('0.00 CR')!, /put text in double quotes \("C"\)/);
    assert.match(numberFormatError('"CR"')!, /Needs digit placeholders/);
    assert.match(numberFormatError('0.00;"CR"')!, /negative section .* needs digit placeholders/);
    assert.match(numberFormatError('0.00;')!, /negative section .* is empty/);
    assert.match(numberFormatError('0.00;0.00')!, /look the same as positive ones/);
    assert.match(numberFormatError('0;0;0;0;0')!, /at most four sections/);
    assert.match(numberFormatError('#,##0,')!, /divides the number by 1,000/);
    assert.match(numberFormatError('0.0.0')!, /one decimal point/);
    assert.match(numberFormatError('0.0,0')!, /comma after the decimal point/);
    assert.match(numberFormatError('# ?/?')!, /more than one number/);
    assert.match(numberFormatError('0%')!, /Percentages/);
    assert.match(numberFormatError('0.00E+00')!, /Scientific/);
    assert.match(numberFormatError('[<0]0')!, /Conditions/);
    assert.match(numberFormatError('[Purple]0')!, /isn’t a colour/);
    assert.match(numberFormatError('"CR 0.00')!, /no closing "/);
    assert.match(numberFormatError('0.00\\')!, /must be followed/);
    assert.match(numberFormatError('10.00')!, /isn't a digit placeholder/);
    assert.match(numberFormatError('0.00 @')!, /fourth section/);
  });

  test('examples, and literal text', () => {
    assert.deepEqual(numberFormatExamples('#,##0.00;(#,##0.00)'), { positive: '1,234.50', negative: '(28.30)' });
    assert.deepEqual(numberFormatExamples('0.00;0.00 "CR"'), { positive: '1234.50', negative: '28.30 CR' });
    assert.deepEqual(numberFormatExamples('#,##0.00'), { positive: '1,234.50', negative: '-28.30' });
    assert.deepEqual(numberFormatExamples('0.0#'), { positive: '1234.5', negative: '-28.3' });
    assert.deepEqual(numberFormatExamples('#.00', 0.5), { positive: '.50', negative: '-28.30' });
    assert.equal(numberFormatExamples('0.00 CR'), undefined);
    assert.equal(numberFormatLiterals('"$"#,##0.00;("$"#,##0.00) "CR"'), '$($)CR', 'spaces aren’t text: they match any spaces');
  });

  test('patterns stay fast on hostile cells', () => {
    const formats = ['#,##0.00;(#,##0.00)', '?????????0.0???????;0.00 "CR"', '_(* #,##0.00_);_(* (#,##0.00);_(* "-"??_);_(@_)', 'General'];
    const cells = ['1'.repeat(MAX_AMOUNT_LENGTH), `${'1,'.repeat(19)}x`, `${' '.repeat(38)}1x`, `(${'1'.repeat(38)}`, `-${'1,111'.repeat(7)}.x`];
    const t0 = performance.now();
    for (const f of formats) for (const c of cells) for (let i = 0; i < 200; i++) readAmount(c, f);
    assert.ok(performance.now() - t0 < 1_000, 'stays well under a second');
    assert.equal(readAmount('1'.repeat(MAX_AMOUNT_LENGTH + 1), 'General'), null, 'longer cells aren’t matched');
  });
});
