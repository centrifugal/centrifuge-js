import { Centrifuge } from './centrifuge';
import { FakeCentrifugoServer } from './fakeServer';
import { HttpStreamTransport } from './transport_http_stream';
import { ProtobufCodec } from './protobuf.codec';
import { TransportName } from './types';

import WebSocket from 'ws';

// Data that can't be decoded, usually the login page of a public network: the client
// tells the application and reconnects, and the delay grows while connections keep
// ending this way.

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

describe('undecodable data', () => {
  const page = '<html>Please log in</html>';
  let server: FakeCentrifugoServer;
  let c: Centrifuge;
  let events: string[];

  beforeEach(async () => {
    server = await FakeCentrifugoServer.start();
  });

  afterEach(async () => {
    c.disconnect();
    await server.close();
  });

  function create(minReconnectDelay: number, maxReconnectDelay: number) {
    c = new Centrifuge([{ transport: 'websocket' as TransportName, endpoint: server.url }], {
      websocket: WebSocket, minReconnectDelay, maxReconnectDelay, networkEventTarget: new EventTarget(),
    });
    events = [];
    c.on('connecting', ctx => events.push(`connecting ${ctx.code}`));
    c.on('connected', () => events.push('connected'));
    c.on('disconnected', ctx => events.push(`disconnected ${ctx.code}`));
    c.on('error', ctx => events.push(`error ${ctx.type}`));
    c.on('message', ctx => events.push(`message ${ctx.data}`));
  }

  const connectedAgain = () => new Promise<void>(resolve => c.once('connected', () => resolve()));
  const sendRaw = (data: string) => (server as any).current.send(data);

  test.each([
    ['a page', page], ['a number', '1'], ['an array', '[]'], ['a wrong id', '{"id":"x"}'],
    ['a wrong error', '{"id":1,"error":"login"}'], ['a wrong push', '{"push":"login"}'],
    ['a wrong publication', '{"push":{"channel":"ch","pub":1}}'],
  ])(
    'on an established connection: %s', async (_, data) => {
      create(1, 10);
      c.connect();
      await c.ready(3000);
      const again = connectedAgain();
      // What came before it is handled, what follows it isn't: neither a message nor a
      // close that stops the client.
      sendRaw(JSON.stringify({ push: { message: { data: 'before' } } }) + '\n' + data);
      server.message('after');
      (server as any).current.close(3500, 'stop');
      await again;
      expect(events).toEqual([
        'connecting 0', 'connected', 'message before', 'error transport', 'connecting 1', 'connected',
      ]);
    });

  test('instead of the connect reply', async () => {
    create(1, 10);
    let connects = 0;
    server.onCommand = cmd => {
      if (cmd.connect !== undefined && ++connects === 1) {
        sendRaw(page);
        return { id: 0, push: {} };
      }
      return null;
    };
    c.connect();
    await c.ready(3000);
    expect(events).toEqual(['connecting 0', 'error transport', 'connected']);
  });

  test('a handler of the error event that disconnects stops the client', async () => {
    create(1, 10);
    const sub = c.newSubscription('ch');
    sub.subscribe();
    c.connect();
    await sub.ready(3000);
    c.once('error', () => c.disconnect());
    sendRaw(page);
    await delay(100);
    expect(events).toEqual(['connecting 0', 'connected', 'error transport', 'disconnected 0']);
    c.connect();
    await sub.ready(3000);
  });

  // A faulty server may send it after every connect, which alone starts the delay from
  // the minimum.
  test('the delay grows while connections end this way', async () => {
    create(20, 30000);
    let connects = 0;
    c.on('connected', () => {
      connects++;
      sendRaw(page);
    });
    c.connect();
    await delay(2000);
    // About 50 or more with a delay that doesn't grow.
    expect(connects).toBeGreaterThanOrEqual(2);
    expect(connects).toBeLessThanOrEqual(20);
  });

  test('a text frame with the protobuf protocol', () => {
    expect(() => new ProtobufCodec().decodeReplies(page as any)).toThrow('unexpected text frame');
  });

  test('decoded by the http_stream transport itself', async () => {
    const codec = new ProtobufCodec();
    const reply = codec.encodeReplies([{ push: { message: { data: new Uint8Array([1]) } } }]);
    // A page with a UTF-8 BOM reads as a length that no reply has.
    const bad = new TextEncoder().encode('\ufeff<html></html>');
    const chunk = new Uint8Array(reply.length + bad.length);
    chunk.set(reply);
    chunk.set(bad, reply.length);
    const transport = new HttpStreamTransport('https://example.com/connection/http_stream', {
      fetch: async () => ({ ok: true, body: new ReadableStream({ start(s) { s.enqueue(chunk); } }) }),
      readableStream: ReadableStream,
      decoder: codec,
    } as any);
    const calls: string[] = [];
    await new Promise<void>(resolve => transport.initialize('protobuf', {
      onOpen: () => calls.push('open'),
      onError: () => calls.push('error'),
      onClose: () => calls.push('close'),
      onMessage: () => calls.push('message'),
      onBadData: () => { calls.push('bad data'); resolve(); },
    }, null));
    await delay(20);
    expect(calls).toEqual(['open', 'message', 'bad data']);
  });
});
