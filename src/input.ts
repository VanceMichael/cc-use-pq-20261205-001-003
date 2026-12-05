import type {Actor, Role} from './model.js';

export class Fault extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) {
    super(message);
  }
}

export function requireThat(value: unknown, code: string, message: string, status = 409): asserts value {
  if (!value) throw new Fault(code, message, status);
}

export function object(raw: unknown, required: readonly string[], optional: readonly string[] = []) {
  requireThat(raw && typeof raw === 'object' && !Array.isArray(raw), 'object', '应提交 JSON 对象', 400);
  const row = raw as Record<string, unknown>;
  const permitted = new Set([...required, ...optional]);
  for (const key of Object.keys(row)) {
    requireThat(permitted.has(key), 'unexpected', '字段不受支持：' + key, 400);
  }
  for (const key of required) {
    requireThat(Object.hasOwn(row,key), 'required', '缺少字段：' + key, 400);
  }
  return row;
}

export function key(raw: unknown, label: string) {
  requireThat(typeof raw === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,79}$/.test(raw),
    'identity', '编号格式无效：' + label, 400);
  return raw;
}

export function text(raw: unknown, label: string, max = 280) {
  requireThat(typeof raw === 'string' && raw.trim().length > 0 && raw.length <= max,
    'text', '说明内容无效：' + label, 400);
  return raw.trim();
}

export function maybeText(raw: unknown, label: string) {
  return raw === undefined || raw === null ? null : text(raw,label);
}

export function number(raw: unknown, label: string, min: number, max: number) {
  requireThat(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= min && raw <= max,
    'range', '整数超出范围：' + label, 400);
  return raw;
}

export const amount = (raw: unknown, label: string) => number(raw,label,1,100000000);
export const time = (raw: unknown, label: string) => number(raw,label,0,4102444800);

export function boolean(raw: unknown, label: string) {
  requireThat(typeof raw === 'boolean', 'boolean', '应提交布尔值：' + label, 400);
  return raw;
}

export function choice<T extends string>(raw: unknown, choices: readonly T[], label: string): T {
  requireThat(choices.some(v=>v===raw), 'choice', '选项无效：' + label, 400);
  return raw as T;
}

export function list<T>(raw: unknown, min: number, max: number, parse: (value: unknown) => T): T[] {
  requireThat(Array.isArray(raw) && raw.length >= min && raw.length <= max,
    'list', '列表长度无效', 400);
  return raw.map(parse);
}

export function unique<T>(rows: T[], id: (row: T) => string): T[] {
  const seen = new Set<string>();
  for (const row of rows) {
    const value = id(row);
    requireThat(!seen.has(value), 'duplicate', '列表存在重复项：' + value, 400);
    seen.add(value);
  }
  return rows;
}

export function role(actor: Actor, ...allowed: Role[]) {
  requireThat(allowed.includes(actor.role), 'role', '当前岗位不能办理此操作',403);
}

export function atLocation(actor: Actor, location: string) {
  requireThat(actor.location === location || actor.role === 'manager', 'location', '当前人员不属于这个门店',403);
}

export function currency(raw: unknown) {
  return choice(raw,['CNY','USD','EUR'],'币种');
}

export function overlap(a: number,b: number,c: number,d: number) {
  return a < d && c < b;
}
