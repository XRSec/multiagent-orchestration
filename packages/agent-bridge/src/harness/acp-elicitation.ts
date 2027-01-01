/**
 * Purpose: Pure zero-dependency ACP `elicitation/create` form parser and JSON-RPC reply encoder.
 * Context: Converts ACP form schemas into PermissionQuestionItem[] for MBot UI and encodes replies with maxSelections bounds.
 * Exports/Usage: Export ACP_FORM_ELICITATION_METHOD, AcpElicitationRpcResponse, ParsedAcpElicitationForm, parseAcpFormElicitation.
 * Prerequisites: Node >= 22.18.0 (erasableSyntaxOnly TS), ../contracts.ts, and ./acp-elicitation-helpers.ts.
 */
import type { PermissionQuestionItem, PermissionResponseInput } from '../contracts.ts';
import {
  OTHER_CHOICE,
  QUESTION_FORM_MESSAGE,
  buildParsedField,
  detectCompanionOtherKeys,
  sortQuestionKeys,
  unsupportedForm,
  validateFormParams,
  type ElicitationProperty,
  type ParsedField,
} from './acp-elicitation-helpers.ts';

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

const RECOMMENDED_SUFFIX_RE = /\s*\(\s*recommended\s*\)\s*$/i;

function stripRecommended(text: string): string {
  return text.replace(RECOMMENDED_SUFFIX_RE, '').trim();
}

function matchChoiceValue(field: ParsedField, rawToken: string): string | undefined {
  const trimmed = rawToken.trim();
  if (!trimmed) return undefined;
  const exact = field.labelToConst?.get(trimmed);
  if (exact !== undefined) return exact;
  const clean = stripRecommended(trimmed);
  const cleanHit = field.labelToConst?.get(clean);
  if (cleanHit !== undefined) return cleanHit;
  const cleanLower = clean.toLowerCase();
  return field.choices?.find(
    (c) => c.value.toLowerCase() === cleanLower || stripRecommended(c.label).toLowerCase() === cleanLower,
  )?.value;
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
  if (field.otherKey) {
    const directOther = firstNonEmptyString([answers[field.otherKey]]);
    if (directOther) return directOther;
  }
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

function parseMultiChoiceTokens(field: ParsedField, rawAnswer: string): {
  selectedValues: string[];
  extraTexts: string[];
} {
  const whole = matchChoiceValue(field, rawAnswer);
  if (whole !== undefined) return { selectedValues: [whole], extraTexts: [] };
  const selectedValues: string[] = [];
  const extraTexts: string[] = [];
  for (const part of rawAnswer.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (field.hasOtherChoice && trimmed.toLowerCase() === OTHER_CHOICE) {
      if (!selectedValues.includes(OTHER_CHOICE)) selectedValues.push(OTHER_CHOICE);
      continue;
    }
    const match = matchChoiceValue(field, trimmed);
    if (match !== undefined && !selectedValues.includes(match)) selectedValues.push(match);
    else if (match === undefined) extraTexts.push(trimmed);
  }
  return { selectedValues, extraTexts };
}

function collectCustomExtras(
  field: ParsedField,
  rawAnswer: string,
  totalFields: number,
  input: PermissionResponseInput,
  parsedExtras: readonly string[],
): string[] {
  const extras = [...parsedExtras];
  const explicitOther = field.otherKey ? input.answers?.[field.otherKey]?.trim() : undefined;
  if (explicitOther && !rawAnswer.includes(explicitOther) && !extras.includes(explicitOther)) extras.push(explicitOther);
  const trimmedCustom = totalFields === 1 ? input.customText?.trim() : undefined;
  if (trimmedCustom && !rawAnswer.includes(trimmedCustom) && !extras.includes(trimmedCustom)) extras.push(trimmedCustom);
  return extras;
}

function encodeMultiSelectField(
  field: ParsedField,
  rawAnswer: string,
  totalFields: number,
  input: PermissionResponseInput,
  content: Record<string, string | number | boolean | string[]>,
): boolean {
  const { selectedValues, extraTexts } = parseMultiChoiceTokens(field, rawAnswer);
  const allExtras = collectCustomExtras(field, rawAnswer, totalFields, input, extraTexts);
  if (allExtras.length > 0) {
    const otherText = allExtras.join(', ');
    if (field.otherKey) {
      content[field.otherKey] = otherText;
      if (field.hasOtherChoice && !selectedValues.includes(OTHER_CHOICE)) selectedValues.push(OTHER_CHOICE);
    } else if (!selectedValues.includes(otherText)) {
      selectedValues.push(otherText);
    }
  }
  const maxSelections = field.question.maxSelections ?? field.property.maxItems;
  if (maxSelections !== undefined && selectedValues.length > maxSelections) return false;
  if (field.property.minItems !== undefined && selectedValues.length < field.property.minItems) return false;
  if (selectedValues.length > 0 || !field.otherKey || field.hasOtherChoice) {
    content[field.key] = selectedValues;
  }
  return true;
}

function encodeSingleChoiceField(
  field: ParsedField,
  rawAnswer: string,
  totalFields: number,
  input: PermissionResponseInput,
  content: Record<string, string | number | boolean | string[]>,
): boolean {
  const matched = matchChoiceValue(field, rawAnswer);
  if (matched !== undefined) {
    content[field.key] = field.property.type === 'boolean' ? matched === 'true' : matched;
    if (field.otherKey) {
      const explicitOther = input.answers?.[field.otherKey]?.trim();
      const singleCustom = totalFields === 1 ? input.customText?.trim() : undefined;
      const otherText = explicitOther || (singleCustom && !rawAnswer.includes(singleCustom) ? singleCustom : '');
      if (otherText) content[field.otherKey] = otherText;
    }
    return true;
  }
  const trimmed = rawAnswer.trim();
  if (field.otherKey) {
    const explicitOther = input.answers?.[field.otherKey]?.trim();
    const singleCustom = totalFields === 1 ? input.customText?.trim() : undefined;
    const isSentinel = field.hasOtherChoice && trimmed.toLowerCase() === OTHER_CHOICE;
    content[field.otherKey] = isSentinel ? (explicitOther || singleCustom || trimmed) : trimmed;
    if (field.hasOtherChoice) content[field.key] = OTHER_CHOICE;
    return true;
  }
  if (field.property.type === 'boolean') return false;
  content[field.key] = trimmed;
  return true;
}

function encodeAllFields(fields: readonly ParsedField[], input: PermissionResponseInput): AcpElicitationRpcResponse {
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const rawAnswer = resolveRawFieldAnswer(field, fields.length, input);
    if (rawAnswer === undefined) {
      if (field.required) return { action: 'cancel' };
      continue;
    }
    if (!field.choices) {
      content[field.key] =
        field.property.type === 'number' || field.property.type === 'integer'
          ? parseNumberAnswer(field.property, rawAnswer)
          : rawAnswer;
    } else if (field.question.multiSelect) {
      if (!encodeMultiSelectField(field, rawAnswer, fields.length, input, content)) return { action: 'decline' };
    } else if (!encodeSingleChoiceField(field, rawAnswer, fields.length, input, content)) {
      return { action: 'decline' };
    }
  }
  return { action: 'accept', content };
}

export function parseAcpFormElicitation(params: unknown): ParsedAcpElicitationForm {
  const { message, properties, required } = validateFormParams(params);
  const { otherKeys, otherChoiceKeys } = detectCompanionOtherKeys(properties, required);
  const companions = new Set(otherKeys.values());
  const keys = sortQuestionKeys(Object.keys(properties).filter((key) => !companions.has(key)));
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
        return { action: 'cancel' };
      }
      return encodeAllFields(fields, input);
    },
  };
}
