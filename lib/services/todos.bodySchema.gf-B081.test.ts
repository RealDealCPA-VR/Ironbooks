/**
 * Gap audit batch B081, F32-03: the To Do list had two sets of zod schemas nothing used (they
 * disagreed with each other and with the service), and its routes, which read the body with
 * parseTodoBody, showed agents no body at all. createTodoSchema / updateTodoSchema
 * (lib/validation/prefs.ts) now describe that body, and the operation classification names them.
 * Because the routes still read the body with parseTodoBody, these tests hold the schemas to the
 * service: the same fields, the same lists, and for every body below the same answer as adding or
 * changing a real to-do.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToJsonSchema } from '@/lib/agent/jsonSchema';
import { allOperations } from '@/lib/agent/operations/registry';
import { createTodoSchema, updateTodoSchema } from '@/lib/validation/prefs';
import { createCustomer } from './customers';
import {
  TODO_ENTITY_TYPES,
  TODO_KINDS,
  TODO_PRIORITIES,
  TODO_STATUSES,
  createTodo,
  parseTodoBody,
  updateTodo,
} from './todos';
import { makeTestCompany, type TestCompany } from './testkit.prefs';

/** The object inside the alias-dropping preprocess. */
function objectOf(schema: z.ZodTypeAny): z.AnyZodObject {
  let s: z.ZodTypeAny = schema;
  while (!(s instanceof z.ZodObject)) {
    if (s instanceof z.ZodEffects) s = s.innerType();
    else throw new Error('not an object schema');
  }
  return s;
}

/** The enum values a field takes (through optional / nullable / union with ''). */
function enumValues(field: z.ZodTypeAny): string[] {
  let s: z.ZodTypeAny = field;
  while (s instanceof z.ZodOptional || s instanceof z.ZodNullable) s = s.unwrap();
  if (s instanceof z.ZodUnion) s = (s.options as z.ZodTypeAny[]).find((o) => o instanceof z.ZodEnum)!;
  return [...(s as z.ZodEnum<[string, ...string[]]>).options];
}

describe('the to-do body schemas follow parseTodoBody', () => {
  it('name every field parseTodoBody reads, and no other', () => {
    const src = fs.readFileSync(path.join(__dirname, 'todos.ts'), 'utf8');
    const fn = src.slice(src.indexOf('export function parseTodoBody'), src.indexOf('function checkInput'));
    const read = [...new Set([...fn.matchAll(/\bb\.(\w+)/g)].map((m) => m[1]))].sort();
    expect(read.length).toBeGreaterThan(10);
    for (const schema of [createTodoSchema, updateTodoSchema]) expect(Object.keys(objectOf(schema).shape).sort()).toEqual(read);
  });

  it("take the service's own lists of kinds, priorities, statuses and record types", () => {
    for (const schema of [createTodoSchema, updateTodoSchema]) {
      const shape = objectOf(schema).shape as Record<string, z.ZodTypeAny>;
      expect(enumValues(shape.kind)).toEqual([...TODO_KINDS]);
      expect(enumValues(shape.type)).toEqual([...TODO_KINDS]);
      expect(enumValues(shape.priority)).toEqual([...TODO_PRIORITIES]);
      expect(enumValues(shape.status)).toEqual([...TODO_STATUSES]);
      expect(enumValues(shape.entityType)).toEqual([...TODO_ENTITY_TYPES]);
    }
  });

  it('describe every field to an agent, and are what the four to-do operations show', () => {
    for (const schema of [createTodoSchema, updateTodoSchema]) {
      const json = zodToJsonSchema(schema) as { properties?: Record<string, { description?: string }> };
      const props = json.properties ?? {};
      expect(Object.keys(props).sort()).toEqual(Object.keys(objectOf(schema).shape).sort());
      for (const [k, p] of Object.entries(props)) expect(p.description?.trim(), k).toBeTruthy();
    }
    const byId = new Map(allOperations().map((o) => [o.id, o]));
    expect(byId.get('todos.create')?.bodySchema).toBe('@/lib/validation/prefs#createTodoSchema');
    expect(byId.get('calendar.todos.create')?.bodySchema).toBe('@/lib/validation/prefs#createTodoSchema');
    expect(byId.get('todos.update')?.bodySchema).toBe('@/lib/validation/prefs#updateTodoSchema');
    expect(byId.get('calendar.todos.update')?.bodySchema).toBe('@/lib/validation/prefs#updateTodoSchema');
  });
});

describe('the to-do body schemas answer as the service does', () => {
  let t: TestCompany;
  let customerId: string;
  let todoId: string;

  beforeAll(async () => {
    t = await makeTestCompany('gf-B081-todos');
    customerId = (await createCustomer(t.ctx, { displayName: 'B081 Todo Customer' })).id;
    todoId = (await createTodo(t.ctx, { title: 'Kept to-do' })).id;
  }, 180_000);
  afterAll(async () => {
    await t.cleanup();
  });

  /** Does POST /api/todos (parseTodoBody, then createTodo) take this body? */
  async function serviceCreates(body: unknown): Promise<boolean> {
    try {
      await createTodo(t.ctx, parseTodoBody(body));
      return true;
    } catch {
      return false;
    }
  }
  async function serviceUpdates(body: unknown): Promise<boolean> {
    try {
      await updateTodo(t.ctx, todoId, parseTodoBody(body));
      return true;
    } catch {
      return false;
    }
  }

  // Bodies either naming style may send. Linking needs both halves and a record that exists: that
  // rule is the service's, and the schemas only describe it, so those bodies are not here.
  const bodies = (): Array<[string, unknown]> => [
    ['title only', { title: 'Call Ann' }],
    ['every Calendar field', { title: 'Meet', notes: 'n', kind: 'meeting', priority: 'high', dueDate: '2026-03-01', dueTime: '14:30', done: false, remindOn: '2026-02-27' }],
    ['the old Lists names', { title: 'Fax', details: 'd', type: 'fax', status: 'inactive' }],
    ['a link to a customer', { title: 'Linked', entityType: 'customer', entityId: customerId }],
    ['blank and null values', { title: 'Blanks', notes: '', dueDate: '', dueTime: null, entityType: '', entityId: '', assignedUserId: '', remindOn: '', kind: null, priority: null, status: null }],
    ['an old Lists timestamp', { title: 'Stamp', dueDate: '2026-03-01T09:05:00+01:00' }],
    ['notes wins over details of any kind', { title: 'Alias', notes: 'n', details: 5 }],
    ['kind wins over type of any kind', { title: 'Alias', kind: 'call', type: 'nonsense' }],
    ['unknown fields are ignored', { title: 'Extra', colour: 'red' }],
    ['no title', { notes: 'n' }],
    ['a blank title', { title: '   ' }],
    ['a title that is not text', { title: 5 }],
    ['a null title', { title: null }],
    ['a title too long', { title: 'x'.repeat(256) }],
    ['notes too long', { title: 'Long', notes: 'x'.repeat(20001) }],
    ['notes that are not text', { title: 'N', notes: 5 }],
    ['an unknown kind', { title: 'K', kind: 'visit' }],
    ['a blank kind', { title: 'K', kind: '' }],
    ['an unknown old type', { title: 'K', type: 'visit' }],
    ['an unknown priority', { title: 'P', priority: 'urgent' }],
    ['an unknown status', { title: 'S', status: 'closed' }],
    ['done that is not true or false', { title: 'D', done: 'yes' }],
    ['done null', { title: 'D', done: null }],
    ['an impossible due day', { title: 'D', dueDate: '2026-02-30' }],
    ['a due day not in YYYY-MM-DD', { title: 'D', dueDate: '03/01/2026' }],
    ['a timestamp with an impossible time', { title: 'D', dueDate: '2026-02-28T24:00:00Z' }],
    ['a bad due time', { title: 'D', dueTime: '2pm' }],
    ['an impossible reminder day', { title: 'R', remindOn: '2026-13-01' }],
    ['an unknown record type', { title: 'E', entityType: 'project', entityId: customerId }],
    ['a record id that is not an id', { title: 'E', entityType: 'customer', entityId: 'abc' }],
    ['an assignee id that is not an id', { title: 'A', assignedUserId: 'pat' }],
    ['not an object', ['title']],
    ['a string', 'Call Ann'],
  ];

  it('adding a to-do: the schema takes exactly the bodies the service takes', async () => {
    const differ: string[] = [];
    let taken = 0;
    for (const [name, body] of bodies()) {
      const service = await serviceCreates(body);
      const schema = createTodoSchema.safeParse(body).success;
      if (service) taken += 1;
      if (service !== schema) differ.push(`${name}: service ${service ? 'takes' : 'refuses'} it, schema ${schema ? 'takes' : 'refuses'} it`);
    }
    expect(differ).toEqual([]);
    expect(taken).toBe(9);
  }, 120_000);

  it('changing a to-do: the schema takes exactly the bodies the service takes', async () => {
    const differ: string[] = [];
    const cases: Array<[string, unknown]> = [
      ...bodies(),
      ['nothing', {}],
      ['mark done', { done: true }],
      ['open again', { done: false }],
      ['clear the due day and time', { dueDate: null, dueTime: '' }],
      ['unlink', { entityType: null, entityId: null }],
      ['unassign', { assignedUserId: null }],
    ];
    let taken = 0;
    for (const [name, body] of cases) {
      const service = await serviceUpdates(body);
      const schema = updateTodoSchema.safeParse(body).success;
      if (service) taken += 1;
      if (service !== schema) differ.push(`${name}: service ${service ? 'takes' : 'refuses'} it, schema ${schema ? 'takes' : 'refuses'} it`);
    }
    expect(differ).toEqual([]);
    expect(taken).toBeGreaterThan(10);
  }, 120_000);
});
