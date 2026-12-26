import { Centrifuge } from './centrifuge';
import { SubscriptionState, TransportName } from './types';
import { FakeCentrifugoServer } from './fakeServer';

import WebSocket from 'ws';

// Channels named as properties of Object.prototype are like any other channel: the
// lookups by channel name must not find the inherited properties.

const inheritedNames = ['constructor', 'toString', 'hasOwnProperty'];

function waitForEvent<T>(emitter: any, event: string, timeout = 5000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for '${event}'`)), timeout);
    emitter.once(event, (ctx: T) => {
      clearTimeout(timer);
      resolve(ctx);
    });
  });
}

describe('channels named as Object.prototype properties', () => {
  let server: FakeCentrifugoServer;
  let c: Centrifuge;

  beforeEach(async () => {
    server = await FakeCentrifugoServer.start();
    c = new Centrifuge([{
      transport: 'websocket' as TransportName,
      endpoint: server.url,
    }], {
      websocket: WebSocket,
      minReconnectDelay: 10,
      maxReconnectDelay: 50,
    });
  });

  afterEach(async () => {
    c.disconnect();
    await server.close();
    // Don't let a failure here affect the other tests.
    for (const obj of [Object.prototype, Object, Object.prototype.toString] as any[]) {
      delete obj.offset;
      delete obj.epoch;
    }
  });

  test.each(['__proto__', ...inheritedNames])('pushes to unknown channel %s are dropped', async (channel) => {
    const publications: any[] = [];
    c.on('publication', ctx => publications.push(ctx));
    server.onCommand = cmd => (cmd.rpc ? { id: cmd.id, rpc: { data: {} } } : undefined);
    c.connect();
    await c.ready();

    const pub = { data: {}, offset: 1337, epoch: 'e' };
    const pushes = [
      { id: 1, channel, pub },
      { channel, pub },
      { channel, join: { info: { client: 'x', user: 'x' } } },
      { channel, leave: { info: { client: 'x', user: 'x' } } },
      { channel, unsubscribe: { code: 2000, reason: 'x' } },
    ];
    pushes.forEach(push => server.sendPush(push));
    // The reply comes after the pushes, so they are processed by then.
    await c.rpc('sync', {});

    expect(publications).toEqual([]);
    expect(({} as any).offset).toBeUndefined();
    expect(({} as any).epoch).toBeUndefined();
    expect((Object as any).offset).toBeUndefined();
    expect(c.state).toBe('connected');
  });

  test.each(inheritedNames)('client-side subscription to %s', async (channel) => {
    expect(c.getSubscription(channel)).toBeNull();
    const sub = c.newSubscription(channel);
    expect(c.getSubscription(channel)).toBe(sub);
    expect(() => c.newSubscription(channel)).toThrow('already exists');

    const subscribed = waitForEvent(sub, 'subscribed');
    sub.subscribe();
    c.connect();
    await subscribed;

    const publication = waitForEvent<any>(sub, 'publication');
    server.publish(channel, { n: 1 });
    expect((await publication).data).toEqual({ n: 1 });

    c.removeSubscription(sub);
    expect(c.getSubscription(channel)).toBeNull();
  });

  test.each(['__proto__', ...inheritedNames])('server-side subscription to %s recovers and is removed', async (channel) => {
    server.connectResult = {
      ...server.connectResult,
      subs: { [channel]: { recoverable: true, offset: 4, epoch: 'e' } },
    };
    c.connect();
    await c.ready();

    const publication = waitForEvent(c, 'publication');
    server.publish(channel, {}, { offset: 5 });
    await publication;

    server.connectResult = { ...server.connectResult, subs: {} };
    const unsubscribed = waitForEvent<any>(c, 'unsubscribed');
    server.closeConnection();
    expect((await unsubscribed).channel).toBe(channel);

    const connects = server.received.filter(cmd => cmd.connect !== undefined);
    expect(Object.entries(connects[1].connect.subs)).toEqual([
      [channel, { recover: true, offset: 5, epoch: 'e' }],
    ]);
  });

  test('__proto__ is rejected by all subscription constructors', () => {
    const channel = '__proto__';
    expect(c.getSubscription(channel)).toBeNull();
    for (const create of [
      () => c.newSubscription(channel),
      () => c.newMapSubscription(channel),
      () => c.newMapClientsSubscription(channel),
      () => c.newMapUsersSubscription(channel),
      () => c.newSharedPollSubscription(channel),
    ]) {
      expect(create).toThrow('Channel name __proto__ is not supported');
    }
    const sub = c.newSubscription('news');
    expect(sub.state).toBe(SubscriptionState.Unsubscribed);
    expect(Object.keys(c.subscriptions())).toEqual(['news']);
  });
});
