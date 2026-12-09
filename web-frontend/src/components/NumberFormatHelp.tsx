import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Popover from '@cloudscape-design/components/popover';
import SpaceBetween from '@cloudscape-design/components/space-between';
import { colorBorderDividerDefault } from '@cloudscape-design/design-tokens';
import { numberFormatExamples } from '../../../shared/number-format';

const CODES: [code: string, meaning: string, reads: string][] = [
  ['0', 'A digit that is always shown', '0.00 reads 5.00, not 5.0'],
  ['#', 'A digit shown only when needed', '#.00 reads .50; 0.0# reads 5.0 or 5.05'],
  ['?', 'A digit, or a space in its place', '0.0? reads 5.0 or 5.05'],
  ['.', 'Decimal point', ''],
  [',', 'Thousands separator, between digits', '1,234 or 1234 (either way)'],
  [';', 'Separates sections: positive;negative;zero', '0.00;(0.00) reads (5.00) as −5'],
  ['General', 'Any number', '5, 5.5 or 1234.567'],
  ['_x or *x', 'Excel’s padding and fill', 'Any spaces, or none'],
];

const EXAMPLES: [shows: string, format: string][] = [
  ['1,234.56 and -28.30', '#,##0.00'],
  ['1,234.56 and (28.30)', '#,##0.00;(#,##0.00)'],
  ['5.01 and 28.30 CR', '0.00;0.00 "CR"'],
  ['5.01 DR and 28.30 CR', '0.00 "DR";0.00 "CR"'],
  ['5.01 and 28.30-', '0.00;0.00-'],
  ['1,234 and -28 (no cents)', '#,##0'],
];

const cell = { padding: '2px 12px 2px 0', verticalAlign: 'top', textAlign: 'left' } as const;
const head = { ...cell, borderBottom: `1px solid ${colorBorderDividerDefault}`, fontWeight: 'bold' } as const;

function Codes() {
  return (
    <table style={{ borderCollapse: 'collapse', width: '100%' }}>
      <thead>
        <tr>
          <th style={head}>Code</th>
          <th style={head}>Means</th>
          <th style={head}>Example</th>
        </tr>
      </thead>
      <tbody>
        {CODES.map(([code, meaning, reads]) => (
          <tr key={code}>
            <td style={cell}>
              <Box variant="code">{code}</Box>
            </td>
            <td style={cell}>{meaning}</td>
            <td style={cell}>{reads}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Examples() {
  return (
    <table style={{ borderCollapse: 'collapse', width: '100%' }}>
      <thead>
        <tr>
          <th style={head}>The statement shows</th>
          <th style={head}>Format</th>
        </tr>
      </thead>
      <tbody>
        {EXAMPLES.map(([shows, format]) => (
          <tr key={format}>
            <td style={cell}>{shows}</td>
            <td style={cell}>
              <Box variant="code">{format}</Box>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** How to write a number format, as Excel writes them: an info button that opens the guide in a popover. */
export function NumberFormatHelp() {
  return (
    <Popover
      header="Number formats"
      size="large"
      position="right"
      triggerType="custom"
      content={
        <SpaceBetween size="s">
          <Box variant="p">
            Write how amounts look in the statement with the codes of Microsoft Excel’s custom number formats.
          </Box>
          <Codes />
          <Box variant="p">
            A format has up to four sections separated by <Box variant="code">;</Box>: positive, negative, zero and text (the text section
            is ignored). With one section, negative amounts are read with a leading <Box variant="code">-</Box>. With a negative section,
            they are read as it shows them, such as <Box variant="code">(0.00)</Box> or <Box variant="code">0.00 "CR"</Box>, without a minus
            sign.
          </Box>
          <Box variant="p">
            Put text in double quotes (<Box variant="code">"CR"</Box>), or a backslash before a single character (
            <Box variant="code">\C</Box>); text is matched ignoring case. Spaces and the characters{' '}
            <Box variant="code">$ - + ( ) : /</Box> need no quotes, and a space matches any number of spaces, or none. Colours such as{' '}
            <Box variant="code">[Red]</Box> are ignored.
          </Box>
          <Examples />
          <Box variant="p">
            Amounts read as negative are taken as debits or credits as the amount settings above say. Characters removed from the
            statement first (Characters to remove, such as <Box variant="code">$</Box>) can’t be matched: leave them out of the format.
          </Box>
        </SpaceBetween>
      }
    >
      <Button variant="inline-icon" iconName="status-info" ariaLabel="How to write a number format" />
    </Popover>
  );
}

/** What a valid format reads, shown under the field: "Reads amounts like 1,234.50, and negative ones like 28.30 CR." */
export function numberFormatExampleText(format: string): string | undefined {
  const f = format.trim();
  const e = f ? numberFormatExamples(f) : undefined;
  return e && `Reads amounts like ${e.positive}, and negative ones like ${e.negative}.`;
}
