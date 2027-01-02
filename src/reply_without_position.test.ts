import { Centrifuge } from './centrifuge';
import { TransportName } from './types';
import { FakeCentrifugoServer } from './fakeServer';

import WebSocket from 'ws';

// A subscribe or connect reply with neither an offset nor an epoch: the server knows no
// stream of the channel, e.g. its broker read from a replica that lags behind. It must
// not drop the position the client knows, or the next recovery starts at the beginning
// of the stream and delivers publications again.

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 600 && !check(); i++) {
    await delay(5);
  }
  expect(check()).toBe(true);
}

describe.each(['client-side', 'server-side'])('%s subscription, a reply without a position', (kind) => {
  let server: FakeCentrifugoServer;
  let c: Centrifuge;
  let replies: any[];
  // Positions the client asked to recover from.
  let asked: any[];

  beforeEach(async () => {
    server = await FakeCentrifugoServer.start();
    asked = [];
    const reply = (req: any) => {
      asked.push(req && req.recover ? [req.offset || 0, req.epoch || ''] : null);
      return { recoverable: true, ...replies[asked.length - 1] };
    };
    if (kind === 'client-side') {
      server.onSubscribe = (_channel, req) => reply(req);
    } else {
      server.onCommand = cmd => cmd.connect ?
        { id: cmd.id, connect: { client: 'c', version: '0.0.0', subs: { news: reply(cmd.connect.subs?.news) } } } : undefined;
    }
    c = new Centrifuge([{ transport: 'websocket' as TransportName, endpoint: server.url }], {
      websocket: WebSocket,
      minReconnectDelay: 10,
      maxReconnectDelay: 20,
      networkEventTarget: new EventTarget(),
    });
  });

  afterEach(async () => {
    c.disconnect();
    await server.close();
  });

  // Connects, and reconnects until every reply was given. Publications go out after
  // the reply of the same index.
  async function run(publications: Record<number, any> = {}) {
    let subscribed = 0, published = 0;
    const sub: any = kind === 'client-side' ? c.newSubscription('news') : c;
    sub.on('subscribed', () => { subscribed++; });
    sub.on('publication', () => { published++; });
    if (kind === 'client-side') {
      sub.subscribe();
    }
    c.connect();
    for (let i = 0, sent = 0; i < replies.length; i++) {
      await waitFor(() => subscribed === i + 1);
      if (publications[i]) {
        server.sendPush({ channel: 'news', pub: { data: {}, ...publications[i] } });
        sent++;
        await waitFor(() => published === sent);
      }
      if (i < replies.length - 1) {
        server.closeConnection();
      }
    }
  }

  test('keeps the known position', async () => {
    replies = [{ offset: 10, epoch: 'e1' }, {}, {}, {}];
    await run();
    expect(asked).toEqual([null, [10, 'e1'], [10, 'e1'], [10, 'e1']]);
  });

  test('takes a position with only an offset or only an epoch', async () => {
    replies = [{ offset: 10, epoch: 'e1' }, { offset: 5 }, { epoch: 'e2' }, {}];
    await run();
    expect(asked).toEqual([null, [10, 'e1'], [5, ''], [0, 'e2']]);
  });

  test('takes the epoch of a new stream from its first publication', async () => {
    replies = [{ offset: 10, epoch: 'e1' }, {}, {}];
    await run({ 1: { offset: 1, epoch: 'e2' } });
    expect(asked).toEqual([null, [10, 'e1'], [1, 'e2']]);
  });

  // An unsubscribe push 2502 exists only for client-side subscriptions.
  (kind === 'client-side' ? test : test.skip)('an invalidated state after a first reply without a position', async () => {
    replies = [{}, {}];
    const sub = c.newSubscription('news');
    sub.subscribe();
    c.connect();
    await sub.ready();
    server.unsubscribe('news', 2502, 'state invalidated');
    await waitFor(() => asked.length === 2);
    expect(asked).toEqual([null, [0, '_']]);
  });

  test('a first reply without a position recovers from the beginning', async () => {
    replies = [{}, {}];
    await run();
    expect(asked).toEqual([null, [0, '']]);
  });
});
