import { claude } from '../../../services/ai.service';
import { costOf, priceOf, startChat } from './ask.provider';
import { queryRows } from './ask.rows';

const tools = [{ name: 'look', description: 'Look', schema: { type: 'object', properties: {} } }];

describe('conversation with the AI (AUT-104)', () => {
  it('sends Claude its own turns back unchanged, followed by all results in one message', async () => {
    const content = [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id: 'a', name: 'look', input: { q: 1 } }, { type: 'tool_use', id: 'b', name: 'look', input: {} }];
    const cfg = { provider: 'claude' as const, apiKey: 'k', model: 'claude-opus-5-5' };
    const sent: any[] = [];
    jest.spyOn(claude(cfg).beta.messages, 'create').mockImplementation((async (body: any) => {
      sent.push(JSON.parse(JSON.stringify(body)));
      return { model: cfg.model, stop_reason: 'tool_use', content, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: null } };
    }) as never);
    const chat = startChat(cfg, 'sys', tools, 'hello');
    expect(await chat.next()).toMatchObject({ stop: 'tools', calls: [{ id: 'a', input: { q: 1 } }, { id: 'b' }], usage: { input: 10, output: 5, cacheRead: 7, cacheWrite: 0 } });
    chat.addResults([{ id: 'a', text: 'x' }, { id: 'b', text: 'no', isError: true }], 'hurry');
    await chat.next();
    expect(sent[1].messages.slice(0, 2)).toEqual([sent[0].messages[0], { role: 'assistant', content }]);
    expect(sent[1].messages[2].content.map((c: any) => c.type)).toEqual(['tool_result', 'tool_result', 'text']);
    // This model refuses these.
    expect(sent[0]).not.toHaveProperty('tool_choice');
    expect(sent[0]).not.toHaveProperty('temperature');
  });

  it('speaks to OpenAI-compatible providers, and survives arguments that are not JSON', async () => {
    const replies = [
      { model: 'm', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'a', function: { name: 'look', arguments: '{"q":' } }] } }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
      { choices: [{ finish_reason: 'stop', message: { content: ' done ' } }] },
    ];
    const bodies: any[] = [];
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (_u, init) => {
      bodies.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify(replies[bodies.length - 1]), { status: 200 });
    });
    const chat = startChat({ provider: 'mistral', apiKey: 'k', model: 'm' }, 'sys', tools, 'hello');
    const first = await chat.next();
    expect(first).toMatchObject({ stop: 'tools', calls: [{ id: 'a', name: 'look' }], usage: { input: 3, output: 2 } });
    expect(first.calls[0].input).toBeUndefined();
    chat.addResults([{ id: 'a', text: 'bad', isError: true }]);
    expect(await chat.next()).toMatchObject({ stop: 'end', text: 'done' });
    expect(bodies[1].messages.map((m: any) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    fetchMock.mockRestore();
  });

  it('prices a turn, with the prices that were entered first', () => {
    const usage = { input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0 };
    expect(costOf(usage, priceOf('claude-opus-5-5')!)).toBeCloseTo(4 + 2 + 0.2);
    expect(costOf(usage, priceOf('claude-opus-5-5', { inputPrice: 1, outputPrice: 2 })!)).toBeCloseTo(1 + 0.2 + 0.1);
    expect(priceOf('unknown')).toBeNull();
  });
});

describe('rows', () => {
  const rows = [
    { _id: '1', who: { name: 'Ann' }, n: 5, cur: 'USD', at: '2026-12-31T22:00:00.000Z', tags: ['a'] },
    { _id: '2', who: null, n: 7.1, cur: 'EUR', at: null, tags: [] },
    { _id: '3', who: { name: 'Bob' }, n: 2, cur: 'USD', at: '2027-01-01T00:00:00.000Z', tags: ['b', 'a'] },
  ];
  const ids = (where: Parameters<typeof queryRows>[1]['where']) => queryRows(rows, { where }).rows.map((r) => (r as { _id: string })._id);
  it('filters, counts and adds up', () => {
    expect(ids([{ field: 'at', op: 'lte', value: '2026-12-31' }])).toEqual(['1']);
    expect(ids([{ field: 'who.name', op: 'in', value: ['bob', 'ann'] }])).toEqual(['1', '3']);
    expect(ids([{ field: 'tags', op: 'eq', value: 'b' }])).toEqual(['3']);
    expect(ids([{ field: 'at', op: 'exists', value: false }])).toEqual(['2']);
    expect(ids([{ field: 'who', op: 'eq', value: null }])).toEqual(['2']);
    expect(queryRows(rows, { groupBy: 'cur', sum: ['n'], limit: 1, sortBy: 'n', descending: true, fields: ['_id'] })).toEqual({
      matched: 3, outOf: 3, sum: { n: 14.1 }, rows: [{ _id: '2' }],
      groups: [{ value: 'EUR', count: 1, sum: { n: 7.1 } }, { value: 'USD', count: 2, sum: { n: 7 } }],
    });
  });
});
