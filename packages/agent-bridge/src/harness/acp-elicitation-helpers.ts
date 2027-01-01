/**
 * Purpose: Pure schema parsing, choice disambiguation, and field construction helpers for ACP form elicitation.
 * Context: Keeps acp-elicitation.ts compact while supporting maxItems -> maxSelections bounds propagation.
 * Exports/Usage: Export ElicitationProperty, ParsedField, unsupportedForm, parseFormSchema, buildParsedField, sortQuestionKeys.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ./acp-stdio-transport.ts.
 */
import type { PermissionQuestionItem, PermissionQuestionOption } from '../contracts.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';

export type PropertyType = 'string' | 'boolean' | 'array' | 'number' | 'integer';

export interface ChoiceSchemaItem {
  readonly const: string;
  readonly title?: string;
  readonly description?: string;
}

export interface ElicitationProperty {
  readonly type: PropertyType;
  readonly title?: string;
  readonly description?: string;
  readonly format?: string;
  readonly default?: unknown;
  readonly minLength?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly enum?: readonly string[];
  readonly oneOf?: readonly ChoiceSchemaItem[];
  readonly items?: {
    readonly enum?: readonly string[];
    readonly anyOf?: readonly ChoiceSchemaItem[];
  };
}

export interface Choice {
  readonly value: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly description?: string;
}

export interface ParsedField {
  readonly key: string;
  readonly property: ElicitationProperty;
  readonly required: boolean;
  readonly otherKey?: string;
  readonly hasOtherChoice: boolean;
  readonly choices?: readonly Choice[];
  readonly labelToConst?: ReadonlyMap<string, string>;
  readonly question: PermissionQuestionItem;
  readonly hadOwnText: boolean;
}

export const OTHER_SUFFIXES = ['__other', '_custom', '_other'] as const;
export const OTHER_CHOICE = 'other';
const Q_KEY_RE = /^q(\d+)$/;
export const QUESTION_FORM_MESSAGE = /^The agent has (?:a question|\d+ questions)\.$/;
const VALID_TYPES = new Set<PropertyType>(['string', 'boolean', 'array', 'number', 'integer']);

export function unsupportedForm(detail?: string): AcpRpcError {
  return new AcpRpcError(-32602, detail ?? 'Unsupported ACP elicitation form');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw unsupportedForm(`Invalid elicitation ${field}`);
  return value;
}

function readOptionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw unsupportedForm(`Invalid elicitation ${field}`);
  return value;
}

function readOptionalBoundInt(value: unknown, field: string, min: number): number | undefined {
  const num = readOptionalFiniteNumber(value, field);
  if (num === undefined) return undefined;
  if (!Number.isInteger(num) || num < min) throw unsupportedForm(`Invalid elicitation ${field}`);
  return num;
}

function readStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw unsupportedForm(`Invalid elicitation ${field}`);
  return value as string[];
}

function parseChoiceItems(value: unknown, field: string): ChoiceSchemaItem[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw unsupportedForm(`Invalid elicitation ${field}`);
  return value.map((item) => {
    const rec = asRecord(item);
    if (!rec || typeof rec.const !== 'string') throw unsupportedForm(`Invalid elicitation ${field} item`);
    const title = readOptionalString(rec.title, `${field}.title`);
    const description = readOptionalString(rec.description, `${field}.description`);
    return { const: rec.const, ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}) };
  });
}

function parsePropertyItems(value: unknown): ElicitationProperty['items'] | undefined {
  if (value === undefined) return undefined;
  const rec = asRecord(value);
  if (!rec) throw unsupportedForm('Invalid elicitation array items');
  const enumVals = readStringArray(rec.enum, 'items.enum');
  const anyOf = parseChoiceItems(rec.anyOf, 'items.anyOf');
  return { ...(enumVals ? { enum: enumVals } : {}), ...(anyOf ? { anyOf } : {}) };
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function parseProperty(raw: unknown): ElicitationProperty {
  const rec = asRecord(raw);
  if (!rec || typeof rec.type !== 'string' || !VALID_TYPES.has(rec.type as PropertyType)) {
    throw unsupportedForm('Unsupported elicitation property type');
  }
  const minItems = readOptionalBoundInt(rec.minItems, 'minItems', 0);
  const maxItems = readOptionalBoundInt(rec.maxItems, 'maxItems', 1);
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
    throw unsupportedForm('Invalid elicitation minItems/maxItems');
  }
  return omitUndefined({
    type: rec.type as PropertyType,
    title: readOptionalString(rec.title, 'title'),
    description: readOptionalString(rec.description, 'description'),
    format: readOptionalString(rec.format, 'format'),
    default: rec.default,
    minLength: readOptionalFiniteNumber(rec.minLength, 'minLength'),
    minItems,
    maxItems,
    enum: readStringArray(rec.enum, 'enum'),
    oneOf: parseChoiceItems(rec.oneOf, 'oneOf'),
    items: parsePropertyItems(rec.items),
  });
}

export function validateFormParams(params: unknown): { message: string; properties: Record<string, ElicitationProperty>; required: Set<string> } {
  const rec = asRecord(params);
  if (!rec || rec.mode !== 'form' || typeof rec.message !== 'string') throw unsupportedForm();
  const schema = asRecord(rec.requestedSchema);
  const rawProps = asRecord(schema?.properties);
  if (!schema || !rawProps) throw unsupportedForm();
  const requiredList = readStringArray(schema.required, 'required') ?? [];
  const properties: Record<string, ElicitationProperty> = {};
  for (const [key, val] of Object.entries(rawProps)) properties[key] = parseProperty(val);
  return { message: rec.message, properties, required: new Set(requiredList) };
}

function getChoiceSchemaList(property: ElicitationProperty): readonly ChoiceSchemaItem[] | undefined {
  return property.type === 'boolean' ? undefined : property.type === 'array' ? property.items?.anyOf : property.oneOf;
}

function isTextCompanion(properties: Record<string, ElicitationProperty>, required: ReadonlySet<string>, candidate: string): boolean {
  const other = properties[candidate];
  return Boolean(other && other.type === 'string' && !other.enum && !other.oneOf && other.format === undefined && !required.has(candidate));
}

function resolveOtherKeyForField(
  key: string, property: ElicitationProperty, properties: Record<string, ElicitationProperty>, required: ReadonlySet<string>,
): { otherKey?: string; hasOtherChoice: boolean } {
  const listed = getChoiceSchemaList(property);
  if (listed?.some((c) => c.const === OTHER_CHOICE) && isTextCompanion(properties, required, `${key}_other`)) {
    return { otherKey: `${key}_other`, hasOtherChoice: true };
  }
  const hasChoices = Boolean(property.enum || property.oneOf || property.type === 'array');
  if (required.has(key) || (property.type !== 'string' && property.type !== 'array') || !hasChoices) return { hasOtherChoice: false };
  const otherKey = OTHER_SUFFIXES.map((suffix) => `${key}${suffix}`).find((c) => isTextCompanion(properties, required, c));
  return { ...(otherKey ? { otherKey } : {}), hasOtherChoice: false };
}

export function detectCompanionOtherKeys(
  properties: Record<string, ElicitationProperty>, required: ReadonlySet<string>,
): { otherKeys: Map<string, string>; otherChoiceKeys: Set<string> } {
  const otherKeys = new Map<string, string>();
  const otherChoiceKeys = new Set<string>();
  for (const [key, property] of Object.entries(properties)) {
    const resolved = resolveOtherKeyForField(key, property, properties, required);
    if (resolved.otherKey) otherKeys.set(key, resolved.otherKey);
    if (resolved.hasOtherChoice) otherChoiceKeys.add(key);
  }
  return { otherKeys, otherChoiceKeys };
}

function defaultChoiceValues(property: ElicitationProperty): Set<unknown> {
  const list = Array.isArray(property.default) ? property.default : [property.default];
  return new Set(list.map((value) => (typeof value === 'boolean' ? String(value) : value)));
}

function extractRawChoices(
  property: ElicitationProperty, hasOtherChoice: boolean,
): Array<{ value: string; label: string; description?: string }> | undefined {
  const listed = getChoiceSchemaList(property);
  const filtered = hasOtherChoice ? listed?.filter((c) => c.const !== OTHER_CHOICE) : listed;
  if (filtered) return filtered.map((c) => ({ value: c.const, label: c.title || c.const, description: c.description }));
  const values = property.type === 'array' ? property.items?.enum : property.enum;
  return values?.map((v) => ({ value: v, label: v }));
}

function disambiguateRawChoices(
  rawChoices: Array<{ value: string; label: string; description?: string }>,
): Array<{ value: string; label: string; description?: string }> {
  const counts = new Map<string, number>();
  for (const c of rawChoices) counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
  const used = new Set<string>();
  return rawChoices.map((c) => {
    let label = c.label;
    if ((counts.get(c.label) ?? 0) > 1 || used.has(label)) {
      const withVal = c.value !== c.label ? `${c.label} (${c.value})` : '';
      if (withVal && !used.has(withVal)) label = withVal;
      else {
        let n = 2;
        while (used.has(`${c.label} (${n})`)) n += 1;
        label = `${c.label} (${n})`;
      }
    }
    used.add(label);
    return { ...c, label };
  });
}

function buildFieldChoices(property: ElicitationProperty, hasOther: boolean, hasOtherChoice: boolean): Choice[] | undefined {
  const defaults = defaultChoiceValues(property);
  if (property.type === 'boolean') {
    return [
      { value: 'true', label: 'Yes', displayLabel: defaults.has('true') ? 'Yes (Recommended)' : 'Yes' },
      { value: 'false', label: 'No', displayLabel: defaults.has('false') ? 'No (Recommended)' : 'No' },
    ];
  }
  const rawChoices = extractRawChoices(property, hasOtherChoice);
  if ((rawChoices?.length === 0 && !hasOther) || (property.type === 'array' && !rawChoices)) throw unsupportedForm();
  if (!rawChoices) return undefined;
  return disambiguateRawChoices(rawChoices).map((c) => ({
    value: c.value, label: c.label, displayLabel: defaults.has(c.value) ? `${c.label} (Recommended)` : c.label,
    ...(c.description ? { description: c.description } : {}),
  }));
}

function buildLabelToConstMap(choices: readonly Choice[] | undefined): ReadonlyMap<string, string> | undefined {
  if (!choices) return undefined;
  const map = new Map<string, string>();
  for (const c of choices) map.set(c.displayLabel, c.value);
  for (const c of choices) if (!map.has(c.label)) map.set(c.label, c.value);
  for (const c of choices) if (!map.has(c.value)) map.set(c.value, c.value);
  return map;
}

function buildQuestionText(key: string, index: number, message: string, ownText: readonly string[]): string {
  const trimmedMsg = message.trim();
  const isBoilerplate = QUESTION_FORM_MESSAGE.test(trimmedMsg);
  const includeShared = Boolean(trimmedMsg) && !(isBoilerplate && ownText.length > 0) && (index === 0 || ownText.length === 0);
  const parts = includeShared ? [trimmedMsg, ...ownText] : ownText;
  return [...new Set(parts)].join('\n\n') || key;
}

export function buildParsedField(
  key: string, index: number, message: string, property: ElicitationProperty,
  required: ReadonlySet<string>, otherKeys: ReadonlyMap<string, string>, otherChoiceKeys: ReadonlySet<string>,
): ParsedField {
  const otherKey = otherKeys.get(key);
  const hasOtherChoice = otherChoiceKeys.has(key);
  const choices = buildFieldChoices(property, otherKey !== undefined, hasOtherChoice);
  const labelToConst = buildLabelToConstMap(choices);
  const ownText = [property.title, property.description].map((s) => s?.trim()).filter((s): s is string => Boolean(s));
  const questionText = buildQuestionText(key, index, message, ownText);
  const options: PermissionQuestionOption[] = (choices ?? []).map((c) => ({ label: c.displayLabel, ...(c.description ? { description: c.description } : {}) }));
  const title = property.title?.trim();
  const isMulti = property.type === 'array';
  const question: PermissionQuestionItem = {
    question: questionText,
    ...(title ? { header: title } : {}),
    options,
    ...(isMulti ? { multiSelect: true } : {}),
    ...(isMulti && property.maxItems !== undefined ? { maxSelections: property.maxItems } : {}),
  };
  return {
    key, property, required: required.has(key), ...(otherKey ? { otherKey } : {}), hasOtherChoice,
    ...(choices ? { choices } : {}), ...(labelToConst ? { labelToConst } : {}), question, hadOwnText: ownText.length > 0,
  };
}

export function sortQuestionKeys(keys: readonly string[]): string[] {
  const qSlots: number[] = [];
  const qEntries: Array<{ key: string; num: number }> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const match = Q_KEY_RE.exec(keys[i]!);
    if (!match) continue;
    qSlots.push(i);
    qEntries.push({ key: keys[i]!, num: Number(match[1]) });
  }
  if (qEntries.length <= 1) return [...keys];
  qEntries.sort((a, b) => a.num - b.num);
  const sorted = [...keys];
  for (let i = 0; i < qSlots.length; i += 1) sorted[qSlots[i]!] = qEntries[i]!.key;
  return sorted;
}
