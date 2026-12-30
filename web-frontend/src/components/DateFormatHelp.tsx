import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Popover from '@cloudscape-design/components/popover';
import SpaceBetween from '@cloudscape-design/components/space-between';
import { colorBorderDividerDefault } from '@cloudscape-design/design-tokens';
import { formatExample, hasYear } from '../../../shared/date-format';

/** Where a date format is entered: each says what it must contain. */
export type DateFormatUse = 'csv' | 'transaction' | 'period' | 'endDate';

const CODES: [code: string, meaning: string, reads: string][] = [
  ['d or dd', 'Day', '5 or 05 (either way)'],
  ['m or mm', 'Month number', '1 or 01 (either way)'],
  ['mmm', 'Month name, short', 'Jan'],
  ['mmmm', 'Month name, full', 'January'],
  ['yy', 'Year, two digits', '26 (69–99 are 1900s)'],
  ['yyyy', 'Year, four digits', '2026'],
  ['ddd or dddd', 'Weekday (ignored)', 'Mon or Monday'],
  ['h, mm, ss', 'Hour, minutes, seconds (ignored)', '2:05:09'],
  ['AM/PM or A/P', 'Half of the day (ignored)', 'PM or P'],
];

const EXAMPLES: [shows: string, format: string][] = [
  ['2026-01-05', 'yyyy-mm-dd'],
  ['01/05/2026', 'mm/dd/yyyy'],
  ['5 Jan 2026', 'd mmm yyyy'],
  ['Jan 5, 2026', 'mmm d, yyyy'],
  ['05-JAN-26', 'dd-mmm-yy'],
  ['20260105', 'yyyymmdd'],
  ['Posted 5/1/2026', '"Posted" d/m/yyyy'],
];

const NOTES: Record<DateFormatUse, string> = {
  csv: 'Enter one format per line. Each date is tried with them in order, and the first that fits is used.',
  transaction: 'Leave out the year if the statement does: dates then take the year that puts them inside the statement period.',
  period: 'Include the year. The start date may leave it out (“Dec 15 to Jan 14, 2026”); it then takes the end date’s year.',
  endDate: 'Include the year: transaction dates without one take theirs from this date.',
};

const cell = { padding: '2px 12px 2px 0', verticalAlign: 'top', textAlign: 'left' } as const;
const head = { ...cell, borderBottom: `1px solid ${colorBorderDividerDefault}`, fontWeight: 'bold' } as const;

function Codes() {
  return (
    <table style={{ borderCollapse: 'collapse', width: '100%' }}>
      <thead>
        <tr>
          <th style={head}>Code</th>
          <th style={head}>Means</th>
          <th style={head}>Reads</th>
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

/** How to write a date format, as Excel writes them: an info button that opens the guide in a popover. */
export function DateFormatHelp({ use }: { use: DateFormatUse }) {
  return (
    <Popover
      header="Date formats"
      size="large"
      position="right"
      triggerType="custom"
      content={
        <SpaceBetween size="s">
          <Box variant="p">
            Write how dates look in the statement with the date codes of Microsoft Excel’s custom number formats. Codes may be upper or
            lower case.
          </Box>
          <Codes />
          <Box variant="p">
            Spaces and punctuation (<Box variant="code">- / . , : ( )</Box>) stand for themselves, and a space matches any number of
            spaces. Put other text in double quotes (<Box variant="code">"Date:"</Box>), or a backslash before a single character (
            <Box variant="code">\T</Box>). As in Excel, <Box variant="code">m</Box> or <Box variant="code">mm</Box> right after an hour or
            right before seconds means minutes. Month and weekday names are read in English.
          </Box>
          <Examples />
          <Box variant="p">{NOTES[use]}</Box>
        </SpaceBetween>
      }
    >
      <Button variant="inline-icon" iconName="status-info" ariaLabel="How to write a date format" />
    </Popover>
  );
}

/** What a valid format reads, shown under the field: "Reads dates like Sep 23, 2026". Undefined for an invalid one. */
export function dateFormatExampleText(format: string, use: DateFormatUse): string | undefined {
  const f = format.trim();
  const example = f ? formatExample(f) : undefined;
  if (!example) return undefined;
  if (use === 'transaction' && !hasYear(f)) return `Reads dates like ${example}, in the year of the statement period.`;
  if (use === 'period') return `Reads dates like ${example}. The start date may leave out the year.`;
  return `Reads dates like ${example}.`;
}
