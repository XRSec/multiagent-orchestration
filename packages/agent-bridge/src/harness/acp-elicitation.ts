/**
 * Purpose: Pure zero-dependency ACP `elicitation/create` form parser and JSON-RPC reply encoder.
 * Context: Converts ACP form schemas into PermissionQuestionItem[] for MBot UI and encodes replies back to ACP format.
 * Exports/Usage: Export ACP_FORM_ELICITATION_METHOD, AcpElicitationRpcResponse, ParsedAcpElicitationForm, parseAcpFormElicitation.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ./acp-stdio-transport.ts (AcpRpcError).
 */
import type {
  PermissionQuestionItem,
  PermissionQuestionOption,
  PermissionResponseInput,
} from '../contracts.ts';
import { AcpRpcError } from './acp-stdio-transport.ts';

export const ACP_FORM_ELICITATION_METHOD = 'elicitation/create';

export type AcpElicitationRpcResponse =
  | { action: 'accept'; content: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' };

export interface ParsedAcpElicitationForm {
  readonly summary: string;
  readonly questions: PermissionQuestionItem[];
  encodeReply(input: PermissionResponseInput): AcpElicitationRpcResponse;
}

type PropertyType = 'string' | 'boolean' | 'array' | 'number' | 'integer';

interface ChoiceSchemaItem {
  readonly const: string;
  readonly title?: string;
  readonly description?: string;
}

interface ElicitationProperty {
  readonly type: PropertyType;
  readonly title?: string;
  readonly description?: string;
  readonly format?: string;
  readonly default?: unknown;
  readonly minLength?: number;
  readonly enum?: readonly string[];
  readonly oneOf?: readonly ChoiceSchemaItem[];
  readonly items?: {
    readonly enum?: readonly string[];
    readonly anyOf?: readonly ChoiceSchemaItem[];
  };
}

interface Choice {
  readonly value: string;
  readonly label: string;
  readonly displayLabel: string;
  readonly description?: string;
}

interface ParsedField {
  readonly key: string;
  readonly property: ElicitationProperty;
  readonly required: boolean;
  readonly otherKey?: string;
  readonly hasOtherChoice: boolean;
  readonly choices?: readonly Choice[];
  readonly question: PermissionQuestionItem;
  readonly hadOwnText: boolean;
}

const OTHER_SUFFIXES = ['__other', '_custom', '_other'] as const;
const OTHER_CHOICE = 'other';
const QUESTION_FORM_MESSAGE = /^The agent has (?:a question|\d+ questions)\.$/;
const RECOMMENDED_SUFFIX_RE = /\s*\(\s*recommended\s*\)\s*$/i;
const VALID_TYPES = new Set<PropertyType>(['string', 'boolean', 'array', 'number', 'integer']);

function unsupportedForm(detail?: string): AcpRpcError {
  return new AcpRpcError(-32602, detail ?? 'Unsupported ACP elicitation form');
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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

function readStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw unsupportedForm(`Invalid elicitation ${field}`);
  }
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
  return omitUndefined({
    type: rec.type as PropertyType,
    title: readOptionalString(rec.title, 'title'),
    description: readOptionalString(rec.description, 'description'),
    format: readOptionalString(rec.format, 'format'),
    default: rec.default,
    minLength: readOptionalFiniteNumber(rec.minLength, 'minLength'),
    enum: readStringArray(rec.enum, 'enum'),
    oneOf: parseChoiceItems(rec.oneOf, 'oneOf'),
    items: parsePropertyItems(rec.items),
  });
}

function validateFormParams(params: unknown): {
  message: string;
  properties: Record<string, ElicitationProperty>;
  required: Set<string>;
} {
  const rec = asRecord(params);
  if (!rec || rec.mode !== 'form' || typeof rec.message !== 'string') throw unsupportedForm();
  const schema = asRecord(rec.requestedSchema);
  const rawProps = asRecord(schema?.properties);
  if (!schema || !rawProps) throw unsupportedForm();
  const requiredList = readStringArray(schema.required, 'required') ?? [];
  const properties: Record<string, ElicitationProperty> = {};
  for (const [key, val] of Object.entries(rawProps)) {
    properties[key] = parseProperty(val);
  }
  return { message: rec.message, properties, required: new Set(requiredList) };
}

function getChoiceSchemaList(property: ElicitationProperty): readonly ChoiceSchemaItem[] | undefined {
  if (property.type === 'boolean') return undefined;
  return property.type === 'array' ? property.items?.anyOf : property.oneOf;
}

function isTextCompanion(
  properties: Record<string, ElicitationProperty>,
  required: ReadonlySet<string>,
  candidate: string,
): boolean {
  const other = properties[candidate];
  return Boolean(
    other && other.type === 'string' && !other.enum && !other.oneOf && other.format === undefined && !required.has(candidate),
  );
}

function resolveOtherKeyForField(
  key: string,
  property: ElicitationProperty,
  properties: Record<string, ElicitationProperty>,
  required: ReadonlySet<string>,
): { otherKey?: string; hasOtherChoice: boolean } {
  const listed = getChoiceSchemaList(property);
  if (listed?.some((c) => c.const === OTHER_CHOICE) && isTextCompanion(properties, required, `${key}_other`)) {
    return { otherKey: `${key}_other`, hasOtherChoice: true };
  }
  const hasChoices = Boolean(property.enum || property.oneOf || property.type === 'array');
  if (required.has(key) || (property.type !== 'string' && property.type !== 'array') || !hasChoices) {
    return { hasOtherChoice: false };
  }
  const otherKey = OTHER_SUFFIXES.map((suffix) => `${key}${suffix}`).find((c) => isTextCompanion(properties, required, c));
  return { ...(otherKey ? { otherKey } : {}), hasOtherChoice: false };
}

function detectCompanionOtherKeys(
  properties: Record<string, ElicitationProperty>,
  required: ReadonlySet<string>,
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
  property: ElicitationProperty,
  hasOtherChoice: boolean,
): Array<{ value: string; label: string; description?: string }> | undefined {
  const listed = getChoiceSchemaList(property);
  const filtered = hasOtherChoice ? listed?.filter((c) => c.const !== OTHER_CHOICE) : listed;
  if (filtered) {
    return filtered.map((c) => ({ value: c.const, label: c.title || c.const, description: c.description }));
  }
  const values = property.type === 'array' ? property.items?.enum : property.enum;
  return values?.map((v) => ({ value: v, label: v }));
}

function buildFieldChoices(
  property: ElicitationProperty,
  hasOther: boolean,
  hasOtherChoice: boolean,
): Choice[] | undefined {
  const defaults = defaultChoiceValues(property);
  if (property.type === 'boolean') {
    return [
      { value: 'true', label: 'Yes', displayLabel: defaults.has('true') ? 'Yes (Recommended)' : 'Yes' },
      { value: 'false', label: 'No', displayLabel: defaults.has('false') ? 'No (Recommended)' : 'No' },
    ];
  }
  const rawChoices = extractRawChoices(property, hasOtherChoice);
  if ((rawChoices?.length === 0 && !hasOther) || (property.type === 'array' && !rawChoices)) {
    throw unsupportedForm();
  }
  return rawChoices?.map((c) => ({
    value: c.value,
    label: c.label,
    displayLabel: defaults.has(c.value) ? `${c.label} (Recommended)` : c.label,
    ...(c.description ? { description: c.description } : {}),
  }));
}

function buildQuestionText(key: string, index: number, message: string, ownText: readonly string[]): string {
  const trimmedMsg = message.trim();
  const isBoilerplate = QUESTION_FORM_MESSAGE.test(trimmedMsg);
  const includeShared = Boolean(trimmedMsg) && !(isBoilerplate && ownText.length > 0) && (index === 0 || ownText.length === 0);
  const parts = includeShared ? [trimmedMsg, ...ownText] : ownText;
  return [...new Set(parts)].join('\n\n') || key;
}

function buildParsedField(
  key: string,
  index: number,
  message: string,
  property: ElicitationProperty,
  required: ReadonlySet<string>,
  otherKeys: ReadonlyMap<string, string>,
  otherChoiceKeys: ReadonlySet<string>,
): ParsedField {
  const otherKey = otherKeys.get(key);
  const hasOtherChoice = otherChoiceKeys.has(key);
  const choices = buildFieldChoices(property, otherKey !== undefined, hasOtherChoice);
  const ownText = [property.title, property.description].map((s) => s?.trim()).filter((s): s is string => Boolean(s));
  const questionText = buildQuestionText(key, index, message, ownText);
  const options: PermissionQuestionOption[] = (choices ?? []).map((c) => ({
    label: c.displayLabel,
    ...(c.description ? { description: c.description } : {}),
  }));
  const title = property.title?.trim();
  const question: PermissionQuestionItem = {
    question: questionText,
    ...(title ? { header: title } : {}),
    options,
    ...(property.type === 'array' ? { multiSelect: true } : {}),
  };
  return {
    key,
    property,
    required: required.has(key),
    ...(otherKey ? { otherKey } : {}),
    hasOtherChoice,
    ...(choices ? { choices } : {}),
    question,
    hadOwnText: ownText.length > 0,
  };
}

function stripRecommended(text: string): string {
  return text.replace(RECOMMENDED_SUFFIX_RE, '').trim();
}

function matchSingleChoice(choices: readonly Choice[], rawToken: string): Choice | undefined {
  const trimmed = rawToken.trim();
  if (!trimmed) return undefined;
  const exact = choices.find((c) => c.value === trimmed || c.label === trimmed || c.displayLabel === trimmed);
  if (exact) return exact;
  const clean = stripRecommended(trimmed);
  const cleanLower = clean.toLowerCase();
  return choices.find(
    (c) =>
      stripRecommended(c.label) === clean ||
      c.value.toLowerCase() === cleanLower ||
      stripRecommended(c.label).toLowerCase() === cleanLower,
  );
}

function firstNonEmptyString(values: readonly unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return undefined;
}

function resolveRawFieldAnswer(
  field: ParsedField,
  totalFields: number,
  input: PermissionResponseInput,
): string | undefined {
  const answers = input.answers ?? {};
  const directKeys = [field.question.question, field.key, ...(field.question.header ? [field.question.header] : [])];
  const directHit = firstNonEmptyString(directKeys.map((k) => answers[k]));
  if (directHit) return directHit;
  if (totalFields === 1) {
    return firstNonEmptyString(Object.values(answers)) ?? firstNonEmptyString([input.customText]);
  }
  return undefined;
}

function parseNumberAnswer(property: ElicitationProperty, text: string): number | string {
  const trimmed = text.trim();
  if (!trimmed) return text;
  const num = Number(trimmed);
  const fits = property.type === 'integer' ? Number.isInteger(num) : Number.isFinite(num);
  return fits ? num : text;
}

function parseMultiChoiceTokens(choices: readonly Choice[], rawAnswer: string): {
  selectedValues: string[];
  extraTexts: string[];
} {
  const whole = matchSingleChoice(choices, rawAnswer);
  if (whole) return { selectedValues: [whole.value], extraTexts: [] };
  const selectedValues: string[] = [];
  const extraTexts: string[] = [];
  for (const part of rawAnswer.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match = matchSingleChoice(choices, trimmed);
    if (match && !selectedValues.includes(match.value)) selectedValues.push(match.value);
    else if (!match) extraTexts.push(trimmed);
  }
  return { selectedValues, extraTexts };
}

function encodeMultiSelectField(
  field: ParsedField,
  rawAnswer: string,
  totalFields: number,
  customText: string | undefined,
  content: Record<string, string | number | boolean | string[]>,
): void {
  const choices = field.choices ?? [];
  const { selectedValues, extraTexts } = parseMultiChoiceTokens(choices, rawAnswer);
  const trimmedCustom = customText?.trim();
  const extraFromCustom = totalFields === 1 && trimmedCustom && !rawAnswer.includes(trimmedCustom) ? [trimmedCustom] : [];
  const allExtras = [...extraTexts, ...extraFromCustom];
  if (allExtras.length > 0) {
    const otherText = allExtras.join(', ');
    if (field.otherKey) {
      content[field.otherKey] = otherText;
      if (field.hasOtherChoice && !selectedValues.includes(OTHER_CHOICE)) selectedValues.push(OTHER_CHOICE);
    } else {
      selectedValues.push(otherText);
    }
  }
  content[field.key] = selectedValues;
}

function applyMatchedSingleChoice(
  field: ParsedField,
  choice: Choice,
  extraOtherText: string | undefined,
  content: Record<string, string | number | boolean | string[]>,
): void {
  content[field.key] = field.property.type === 'boolean' ? choice.value === 'true' : choice.value;
  if (field.otherKey && extraOtherText) {
    content[field.otherKey] = extraOtherText;
  }
}

function extractExtraCustom(totalFields: number, customText: string | undefined, rawAnswer: string): string | undefined {
  const trimmed = customText?.trim();
  return totalFields === 1 && trimmed && !rawAnswer.includes(trimmed) ? trimmed : undefined;
}

function encodeSingleChoiceField(
  field: ParsedField,
  rawAnswer: string,
  totalFields: number,
  customText: string | undefined,
  content: Record<string, string | number | boolean | string[]>,
): void {
  const choices = field.choices ?? [];
  const direct = matchSingleChoice(choices, rawAnswer);
  if (direct) {
    applyMatchedSingleChoice(field, direct, extractExtraCustom(totalFields, customText, rawAnswer), content);
    return;
  }
  const commaIdx = rawAnswer.indexOf(',');
  const headMatch = commaIdx > 0 ? matchSingleChoice(choices, rawAnswer.slice(0, commaIdx)) : undefined;
  const tail = commaIdx > 0 ? rawAnswer.slice(commaIdx + 1).trim() : '';
  if (headMatch && tail) {
    applyMatchedSingleChoice(field, headMatch, tail, content);
    return;
  }
  if (field.otherKey) {
    content[field.otherKey] = rawAnswer.trim();
    if (field.hasOtherChoice) content[field.key] = OTHER_CHOICE;
    return;
  }
  if (field.property.type === 'boolean') throw unsupportedForm(`Invalid boolean answer for elicitation field "${field.key}"`);
  content[field.key] = rawAnswer.trim();
}

function encodeAllFields(
  fields: readonly ParsedField[],
  input: PermissionResponseInput,
): Record<string, string | number | boolean | string[]> {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const rawAnswer = resolveRawFieldAnswer(field, fields.length, input);
    if (rawAnswer === undefined) {
      if (field.required) throw unsupportedForm(`Missing answer for required elicitation field "${field.key}"`);
      continue;
    }
    if (!field.choices) {
      content[field.key] =
        field.property.type === 'number' || field.property.type === 'integer'
          ? parseNumberAnswer(field.property, rawAnswer)
          : rawAnswer;
    } else if (field.question.multiSelect) {
      encodeMultiSelectField(field, rawAnswer, fields.length, input.customText, content);
    } else {
      encodeSingleChoiceField(field, rawAnswer, fields.length, input.customText, content);
    }
  }
  return content;
}

export function parseAcpFormElicitation(params: unknown): ParsedAcpElicitationForm {
  const { message, properties, required } = validateFormParams(params);
  const { otherKeys, otherChoiceKeys } = detectCompanionOtherKeys(properties, required);
  const companions = new Set(otherKeys.values());
  const keys = Object.keys(properties).filter((key) => !companions.has(key));
  if (keys.length === 0) throw unsupportedForm();

  const fields = keys.map((key, index) =>
    buildParsedField(key, index, message, properties[key]!, required, otherKeys, otherChoiceKeys),
  );
  const questions = fields.map((f) => f.question);
  const trimmedMsg = message.trim();
  const isBoilerplate = QUESTION_FORM_MESSAGE.test(trimmedMsg);
  const summary =
    isBoilerplate && fields[0]?.hadOwnText ? fields[0].question.question : trimmedMsg || fields[0]!.question.question;

  return {
    summary,
    questions,
    encodeReply(input: PermissionResponseInput): AcpElicitationRpcResponse {
      if (input.cancelled || input.optionId === 'deny' || (!input.optionId && !input.answers && !input.customText)) {
        return { action: 'decline' };
      }
      return { action: 'accept', content: encodeAllFields(fields, input) };
    },
  };
}
