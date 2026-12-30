import { Centrifuge } from './centrifuge';
import { TransportName } from './types';
import { errorCodes } from './codes';

import { ReadableStream } from 'node:stream/web';

// The server refuses an emulation request for what it is, e.g. for a body over its
// limit: only the calls in it fail, at once, and the connection goes on.

const limit = 1000;

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// A server behind the http_stream transport which answers 413 to a command request
// with a body over the limit, or the status to one the test refuses.
class LimitedServer {
  connects = 0;
  refused = 0;
  status = 429;
  refuse: (cmd: any) => boolean = () => false;
  // The reply to a command instead of the default one.
  onCommand: (cmd: any) => any = () => undefined;
  private stream: any = null;

  fetch = (url: string, opts: any): Promise<any> => {
    if (url.endsWith('/emulation')) {
      if (opts.body.length > limit) {
        this.refused++;
        return Promise.resolve({ ok: false, status: 413 });
      }
      const cmds = JSON.parse(opts.body).data.trim().split('\n').map((line: string) => JSON.parse(line));
      if (cmds.some(this.refuse)) {
        this.refused++;
        return Promise.resolve({ ok: false, status: this.status });
      }
      for (const cmd of cmds) {
        this.reply({ id: cmd.id, ...(this.onCommand(cmd) || (cmd.subscribe ? { subscribe: {} } : { rpc: { data: {} } })) });
      }
      return Promise.resolve({ ok: true, status: 204 });
    }
    this.connects++;
    const body = new ReadableStream({
      start: (controller) => {
        this.stream = controller;
        this.reply({ id: JSON.parse(opts.body).id, connect: { client: 'fake', version: '0.0.0' } });
        opts.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
      },
    });
    return Promise.resolve({ ok: true, status: 200, body });
  };

  private reply(reply: any) {
    this.stream.enqueue(new TextEncoder().encode(JSON.stringify(reply) + '\n'));
  }
}

describe('refused emulation request', () => {
  let server: LimitedServer;
  let client: Centrifuge;
  let errors: any[];

  beforeEach(() => {
    errors = [];
    server = new LimitedServer();
    client = new Centrifuge([{
      transport: 'http_stream' as TransportName,
      endpoint: 'http://localhost:1/connection/http_stream',
    }], {
      fetch: server.fetch,
      readableStream: ReadableStream,
      emulationEndpoint: 'http://localhost:1/emulation',
      timeout: 1000,
    });
  });

  afterEach(() => client.disconnect());

  test('subscribes too large together are retried without a reconnect', async () => {
    const subs = Array.from({ length: 10 }, (_, i) => {
      const sub = client.newSubscription('ch' + i, {
        data: 'x'.repeat(200),
        minResubscribeDelay: 10,
        maxResubscribeDelay: 50,
      });
      sub.on('error', ctx => errors.push(ctx));
      sub.subscribe();
      return sub;
    });
    client.connect();
    await Promise.all(subs.map(sub => sub.ready(900)));

    expect(server.refused).toBe(1);
    expect(server.connects).toBe(1);
    expect(errors).toHaveLength(10);
    expect(errors[0]).toMatchObject({ type: 'subscribe', error: { code: errorCodes.transportWriteError } });
  });

  // The server holds a map subscribe from its first page until an unsubscribe: it
  // answers another one with "already subscribed".
  function mapSubscription(refuse: (cmd: any) => boolean) {
    let held = false;
    server.onCommand = cmd => {
      if (cmd.unsubscribe) {
        held = false;
        return { unsubscribe: {} };
      }
      if (cmd.subscribe && !cmd.subscribe.cursor) {
        if (held) {
          return { error: { code: 105, message: 'already subscribed' } };
        }
        held = true;
        return { subscribe: { phase: 2, epoch: 'e', offset: 1, cursor: 'next', state: [] } };
      }
      return undefined;
    };
    server.refuse = cmd => server.refused === 0 && !!cmd.subscribe && refuse(cmd);
    const sub = client.newMapSubscription('map', { minResubscribeDelay: 10, maxResubscribeDelay: 50 });
    sub.on('error', ctx => errors.push(ctx.error.code));
    return sub;
  }

  test.each([
    ['first', (cmd: any) => !cmd.subscribe.cursor],
    ['later', (cmd: any) => !!cmd.subscribe.cursor],
  ])('a %s page of a map subscribe is retried without a reconnect', async (_name, refuse) => {
    const sub = mapSubscription(refuse);
    sub.subscribe();
    client.connect();
    await sub.ready(900);
    expect(server.refused).toBe(1);
    expect(server.connects).toBe(1);
    expect(errors).toEqual([errorCodes.transportWriteError]);
  });

  test('a later page of a map subscribe unsubscribed meanwhile', async () => {
    const sub = mapSubscription(cmd => {
      if (!cmd.subscribe.cursor) {
        return false;
      }
      // The request is in flight.
      sub.unsubscribe();
      sub.subscribe();
      return true;
    });
    const unsubscribed = new Promise(resolve => sub.once('unsubscribed', resolve));
    sub.subscribe();
    client.connect();
    await unsubscribed;
    await sub.ready(900);
    expect(server.refused).toBe(1);
    expect(server.connects).toBe(1);
    expect(errors).toEqual([]);
  });

  test('a map subscribe unsubscribed before a refused page is sent again', async () => {
    const sub = mapSubscription(cmd => !!cmd.subscribe.cursor);
    sub.once('error', () => setTimeout(() => {
      sub.unsubscribe();
      sub.subscribe();
    }, 0));
    const unsubscribed = new Promise(resolve => sub.once('unsubscribed', resolve));
    sub.subscribe();
    client.connect();
    await unsubscribed;
    await sub.ready(900);
    expect(server.connects).toBe(1);
    expect(errors).toEqual([errorCodes.transportWriteError]);
  });

  test('a map subscribe starts over when the client reconnected before a refused page is sent again', async () => {
    const sub = mapSubscription(cmd => !!cmd.subscribe.cursor);
    const onCommand = server.onCommand;
    const first: number[] = [];
    server.onCommand = cmd => {
      if (cmd.subscribe && !cmd.subscribe.cursor) {
        first.push(server.connects);
        // A new connection holds nothing.
        return { subscribe: { phase: 2, epoch: 'e', offset: 1, cursor: 'next', state: [] } };
      }
      return onCommand(cmd);
    };
    sub.once('error', () => {
      client.disconnect();
      client.connect();
    });
    sub.subscribe();
    client.connect();
    await sub.ready(900);
    expect(first).toEqual([1, 2]);
  });

  // Tracks two keys; the first untrack of one is refused.
  async function trackAndRefuseUntrack() {
    server.onCommand = cmd => cmd.sub_refresh ? { sub_refresh: {} } : cmd.unsubscribe ? { unsubscribe: {} } : undefined;
    const sub = client.newSharedPollSubscription('poll', {
      getSignature: async ctx => ({ keys: ctx.keys, signature: 's' }),
    });
    sub.on('error', () => { /* no-op */ });
    sub.subscribe();
    client.connect();
    await sub.ready();
    sub.track(['a', 'b']);
    await delay(50);
    server.refuse = cmd => !!cmd.sub_refresh && !!cmd.sub_refresh.untrack && server.refused === 0;
    return sub;
  }

  test('an untrack of shared poll keys reconnects at once', async () => {
    const sub = await trackAndRefuseUntrack();
    const connecting = new Promise(resolve => client.once('connecting', resolve));
    const started = Date.now();
    sub.untrack(['a']);
    await connecting;
    expect(Date.now() - started).toBeLessThan(500);
    await sub.ready(900);
    expect(server.refused).toBe(1);
    expect(server.connects).toBe(2);
  });

  test('an untrack of a subscription unsubscribed meanwhile does not reconnect', async () => {
    const sub = await trackAndRefuseUntrack();
    const refuse = server.refuse;
    server.refuse = cmd => {
      const refused = refuse(cmd);
      if (refused) {
        // The request is in flight.
        sub.unsubscribe();
      }
      return refused;
    };
    const connecting = jest.fn();
    client.on('connecting', connecting);
    sub.untrack(['a']);
    await delay(100);
    expect(server.refused).toBe(1);
    expect(connecting).not.toHaveBeenCalled();
  });

  test('a later stream page of a recovering map subscribe is sent again', async () => {
    const pages: string[] = [];
    server.onCommand = cmd => {
      if (!cmd.subscribe) {
        return undefined;
      }
      const { phase, offset } = cmd.subscribe;
      pages.push(`${server.connects} ${phase === 1 ? 'stream' : 'state'} ${offset || 0}`);
      const live = { epoch: 'e', recoverable: true };
      if (phase !== 1) {
        return { subscribe: { ...live, offset: 1 } };
      }
      return { subscribe: offset === 1
        ? { phase: 1, epoch: 'e', offset: 2, publications: [{ key: 'a', data: 1, offset: 2 }] }
        : { ...live, offset: 2, was_recovering: true, recovered: true } };
    };
    server.refuse = cmd => server.refused === 0 && !!cmd.subscribe && cmd.subscribe.offset === 2;
    const sub = client.newMapSubscription('map', { minResubscribeDelay: 10, maxResubscribeDelay: 50 });
    sub.subscribe();
    client.connect();
    await sub.ready(900);
    client.disconnect();
    client.connect();
    await sub.ready(900);
    expect(server.refused).toBe(1);
    expect(pages).toEqual(['1 state 0', '2 stream 1', '2 stream 2']);
  });

  test('a refused map page is not sent on another connection', async () => {
    const pages: string[] = [];
    server.onCommand = cmd => {
      if (!cmd.subscribe) {
        return undefined;
      }
      pages.push(`${server.connects} ${cmd.subscribe.channel} ${cmd.subscribe.cursor || 'first'}`);
      return { subscribe: cmd.subscribe.cursor
        ? { epoch: 'e', offset: 1 }
        : { phase: 2, epoch: 'e', offset: 1, cursor: 'next', state: [] } };
    };
    // Both second pages go in one request: the first replies come together.
    server.refuse = cmd => server.refused === 0 && !!cmd.subscribe && !!cmd.subscribe.cursor;
    const options = { minResubscribeDelay: 50, maxResubscribeDelay: 100 };
    const a = client.newMapSubscription('a', options);
    const b = client.newMapSubscription('b', options);
    a.once('error', () => {
      client.disconnect();
      client.connect();
    });
    a.subscribe();
    b.subscribe();
    client.connect();
    await client.ready();
    client.startBatching();
    await delay(30);
    client.stopBatching();
    await Promise.all([a.ready(900), b.ready(900)]);
    expect(server.refused).toBe(1);
    expect(pages.filter(page => page.startsWith('2 b'))).toEqual(['2 b first', '2 b next']);
  });

  test.each([400, 413, 429])('with status %d fails its call', async (status) => {
    server.status = status;
    server.refuse = cmd => !!cmd.rpc;
    client.connect();
    await client.ready();
    const started = Date.now();
    await expect(client.rpc('m', {})).rejects.toMatchObject({ code: errorCodes.transportWriteError });
    expect(Date.now() - started).toBeLessThan(500);
    expect(server.connects).toBe(1);
  });

  test('fails its call at once, and no other', async () => {
    client.connect();
    await client.ready();

    const small = client.rpc('small', {});
    const started = Date.now();
    await expect(client.rpc('large', 'x'.repeat(limit))).rejects.toMatchObject({ code: errorCodes.transportWriteError });
    expect(Date.now() - started).toBeLessThan(500);
    await small;
    await client.rpc('small', {});
    expect(server.connects).toBe(1);
  });
});
