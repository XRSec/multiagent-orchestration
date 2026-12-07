/**
 * Purpose: Zero-dependency 5-field cron expression parser, matcher, and next-run calculator.
 * Context: Powers scheduled routine evaluation in @multiagent/daemon-server without external cron packages.
 * Exports/Usage: Export parseCronExpression, matchesCron, computeNextCronDate, and ParsedCronExpression.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly & verbatimModuleSyntax).
 */

export interface ParsedCronExpression {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

export interface CronMatchOptions {
  readonly utc?: boolean;
}

interface FieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly wrapSevenToZero?: boolean;
}

const MINUTE_SPEC: FieldSpec = { name: 'minute', min: 0, max: 59 };
const HOUR_SPEC: FieldSpec = { name: 'hour', min: 0, max: 23 };
const DOM_SPEC: FieldSpec = { name: 'day-of-month', min: 1, max: 31 };
const MONTH_SPEC: FieldSpec = { name: 'month', min: 1, max: 12 };
const DOW_SPEC: FieldSpec = { name: 'day-of-week', min: 0, max: 7, wrapSevenToZero: true };

const MAX_SEARCH_MINUTES = 4 * 366 * 24 * 60;

function parseBoundedInt(raw: string, spec: FieldSpec): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron ${spec.name} token "${raw}".`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
    throw new Error(`Cron ${spec.name} value ${raw} must be between ${spec.min} and ${spec.max}.`);
  }
  return value;
}

function addRangeValues(
  target: Set<number>,
  start: number,
  end: number,
  step: number,
  spec: FieldSpec,
): void {
  if (start > end) {
    throw new Error(`Invalid cron ${spec.name} range ${start}-${end}.`);
  }
  for (let val = start; val <= end; val += step) {
    target.add(spec.wrapSevenToZero && val === 7 ? 0 : val);
  }
}

function parseSegment(segment: string, spec: FieldSpec, target: Set<number>): void {
  const slashParts = segment.split('/');
  if (slashParts.length > 2 || slashParts[0].length === 0) {
    throw new Error(`Invalid cron ${spec.name} segment "${segment}".`);
  }
  const step = slashParts.length === 2 ? Number(slashParts[1]) : 1;
  if (slashParts.length === 2 && (!/^\d+$/.test(slashParts[1]) || !Number.isInteger(step) || step < 1)) {
    throw new Error(`Invalid cron ${spec.name} step "${slashParts[1]}".`);
  }

  const base = slashParts[0];
  if (base === '*') {
    addRangeValues(target, spec.min, spec.max, step, spec);
    return;
  }
  const dashParts = base.split('-');
  if (dashParts.length === 1) {
    const single = parseBoundedInt(dashParts[0], spec);
    if (slashParts.length === 2) {
      addRangeValues(target, single, spec.max, step, spec);
    } else {
      target.add(spec.wrapSevenToZero && single === 7 ? 0 : single);
    }
    return;
  }
  if (dashParts.length === 2) {
    const start = parseBoundedInt(dashParts[0], spec);
    const end = parseBoundedInt(dashParts[1], spec);
    addRangeValues(target, start, end, step, spec);
    return;
  }
  throw new Error(`Invalid cron ${spec.name} segment "${segment}".`);
}

function parseField(rawField: string, spec: FieldSpec): { values: Set<number>; restricted: boolean } {
  const trimmed = rawField.trim();
  if (trimmed.length === 0) {
    throw new Error(`Empty cron ${spec.name} field.`);
  }
  const values = new Set<number>();
  for (const segment of trimmed.split(',')) {
    parseSegment(segment, spec, values);
  }
  if (values.size === 0) {
    throw new Error(`Cron ${spec.name} field "${rawField}" matched no values.`);
  }
  return { values, restricted: trimmed !== '*' };
}

export function parseCronExpression(expr: string): ParsedCronExpression {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression "${expr}": expected 5 fields, got ${fields.length}.`);
  }
  const minute = parseField(fields[0], MINUTE_SPEC);
  const hour = parseField(fields[1], HOUR_SPEC);
  const dom = parseField(fields[2], DOM_SPEC);
  const month = parseField(fields[3], MONTH_SPEC);
  const dow = parseField(fields[4], DOW_SPEC);

  return {
    source: expr.trim(),
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted,
  };
}

function matchesParsed(parsed: ParsedCronExpression, date: Date, utc: boolean): boolean {
  const minute = utc ? date.getUTCMinutes() : date.getMinutes();
  const hour = utc ? date.getUTCHours() : date.getHours();
  const dom = utc ? date.getUTCDate() : date.getDate();
  const month = (utc ? date.getUTCMonth() : date.getMonth()) + 1;
  const dow = utc ? date.getUTCDay() : date.getDay();

  if (!parsed.minutes.has(minute) || !parsed.hours.has(hour) || !parsed.months.has(month)) {
    return false;
  }
  if (parsed.domRestricted && parsed.dowRestricted) {
    return parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow);
  }
  return parsed.daysOfMonth.has(dom) && parsed.daysOfWeek.has(dow);
}

export function matchesCron(expr: string, date: Date, options?: CronMatchOptions): boolean {
  if (Number.isNaN(date.getTime())) {
    throw new Error('Invalid Date provided to matchesCron.');
  }
  const parsed = parseCronExpression(expr);
  return matchesParsed(parsed, date, options?.utc ?? true);
}

export function computeNextCronDate(
  expr: string,
  afterDate: Date,
  options?: CronMatchOptions,
): Date {
  if (Number.isNaN(afterDate.getTime())) {
    throw new Error('Invalid Date provided to computeNextCronDate.');
  }
  const parsed = parseCronExpression(expr);
  const utc = options?.utc ?? true;
  const cursor = new Date(Math.floor(afterDate.getTime() / 60_000) * 60_000 + 60_000);

  for (let step = 0; step < MAX_SEARCH_MINUTES; step += 1) {
    const month = (utc ? cursor.getUTCMonth() : cursor.getMonth()) + 1;
    if (!parsed.months.has(month)) {
      cursor.setTime(cursor.getTime() + 24 * 60 * 60_000);
      if (utc) cursor.setUTCHours(0, 0, 0, 0);
      else cursor.setHours(0, 0, 0, 0);
      continue;
    }
    if (matchesParsed(parsed, cursor, utc)) {
      return cursor;
    }
    cursor.setTime(cursor.getTime() + 60_000);
  }
  throw new Error(`Cron expression "${expr}" has no occurrence within 4 years.`);
}
