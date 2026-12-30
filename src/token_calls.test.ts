import { Centrifuge } from './centrifuge';
import { FakeCentrifugoServer } from './fakeServer';

import WebSocket from 'ws';

// When the callbacks of the app giving a token or data are called, and when not.

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

describe('calls of getToken', () => {
  let server: FakeCentrifugoServer;
  let client: Centrifuge;

  beforeEach(async () => {
    server = await FakeCentrifugoServer.start();
  });

  afterEach(async () => {
    client.disconnect();
    await server.close();
  });

  // Connects with an expired token; with the new one, the first attempts fail before
  // the server replies to the connect.
  async function connectWithFailures(failures: number, reply: (cmd: any) => any) {
    let calls = 0;
    const tokens: string[] = [];
    client = new Centrifuge(server.url, {
      websocket: WebSocket,
      token: 'old',
      getToken: async () => 'new' + (++calls),
      minReconnectDelay: 1,
      maxReconnectDelay: 10,
    });
    client.on('error', () => { /* no-op */ });
    server.onCommand = (cmd) => {
      if (!cmd.connect) {
        return undefined;
      }
      tokens.push(cmd.connect.token);
      if (cmd.connect.token === 'old') {
        return reply(cmd);
      }
      if (failures-- > 0) {
        server.closeConnection();
        return {};
      }
      return undefined;
    };
    client.connect();
    await client.ready(3000);
    return { calls, tokens };
  }

  test('a new token after error 109 is kept while attempts fail', async () => {
    const { calls, tokens } = await connectWithFailures(3, cmd => ({ id: cmd.id, error: { code: 109, message: 'token expired' } }));
    expect(tokens).toEqual(['old', 'new1', 'new1', 'new1', 'new1']);
    expect(calls).toBe(1);
  });

  test('a new token after code 3014 is kept while attempts fail', async () => {
    const { calls, tokens } = await connectWithFailures(3, () => ({ push: { disconnect: { code: 3014, reason: 'state invalidated' } } }));
    expect(tokens).toEqual(['old', 'new1', 'new1', 'new1', 'new1']);
    expect(calls).toBe(1);
  });

  test('a new token refused with error 109 is replaced', async () => {
    let calls = 0;
    client = new Centrifuge(server.url, {
      websocket: WebSocket,
      token: 'old',
      getToken: async () => 'new' + (++calls),
      minReconnectDelay: 1,
      maxReconnectDelay: 10,
    });
    client.on('error', () => { /* no-op */ });
    server.onCommand = cmd => cmd.connect && cmd.connect.token !== 'new2'
      ? { id: cmd.id, error: { code: 109, message: 'token expired' } }
      : undefined;
    client.connect();
    await client.ready(3000);
    expect(calls).toBe(2);
  });

  test('a new token refused for good is not used by the next connect()', async () => {
    const tokens: string[] = [];
    let calls = 0;
    client = new Centrifuge(server.url, {
      websocket: WebSocket,
      token: 'old',
      getToken: async () => 'new' + (++calls),
      minReconnectDelay: 1,
      maxReconnectDelay: 10,
    });
    client.on('error', () => { /* no-op */ });
    server.onCommand = (cmd) => {
      if (!cmd.connect) {
        return undefined;
      }
      tokens.push(cmd.connect.token);
      switch (cmd.connect.token) {
        case 'old': return { id: cmd.id, error: { code: 109, message: 'token expired' } };
        case 'new1': return { push: { disconnect: { code: 3500, reason: 'invalid token' } } };
        default: return undefined;
      }
    };
    const disconnected = new Promise<any>(resolve => client.once('disconnected', resolve));
    client.connect();
    expect((await disconnected).code).toBe(3500);
    client.connect();
    await client.ready(3000);
    expect(tokens).toEqual(['old', 'new1', 'new2']);
  });

  // Connects with a token the server refuses with the code, then again.
  async function connectAfter(code: number, options: any, meanwhile = () => { /* no-op */ }) {
    const tokens: string[] = [];
    client = new Centrifuge(server.url, { websocket: WebSocket, token: 'old', ...options });
    client.on('error', () => { /* no-op */ });
    server.onCommand = (cmd) => {
      if (!cmd.connect) {
        return undefined;
      }
      tokens.push(cmd.connect.token);
      if (tokens.length > 1) {
        return undefined;
      }
      meanwhile();
      return { push: { disconnect: { code, reason: 'refused' } } };
    };
    const disconnected = new Promise(resolve => client.once('disconnected', resolve));
    client.connect();
    await disconnected;
    client.connect();
    await client.ready(3000);
    return tokens;
  }

  test('a token set while the server refuses the old one is used', async () => {
    const getToken = jest.fn(async () => 'new');
    const tokens = await connectAfter(3500, { getToken }, () => client.setToken('app'));
    expect(tokens).toEqual(['old', 'app']);
    expect(getToken).not.toHaveBeenCalled();
  });

  test('a token is kept when the server stops the client for another reason', async () => {
    const getToken = jest.fn(async () => 'new');
    expect(await connectAfter(3504, { getToken })).toEqual(['old', 'old']);
    expect(getToken).not.toHaveBeenCalled();
  });

  test('a refused token is kept without getToken', async () => {
    expect(await connectAfter(3500, {})).toEqual(['old', 'old']);
  });

  test('not called for a subscription when the client disconnected during getState', async () => {
    client = new Centrifuge(server.url, { websocket: WebSocket });
    let states = 0;
    let tokens = 0;
    let finish: any;
    const sub = client.newSubscription('ch', {
      getState: () => {
        states++;
        return new Promise(resolve => { finish = () => resolve({ offset: 5, epoch: 'e' }); });
      },
      getToken: async () => { tokens++; return 'token'; },
    });
    sub.subscribe();
    client.connect();
    await client.ready();
    await delay(20);
    expect(states).toBe(1);

    client.disconnect();
    finish();
    await delay(20);
    expect(tokens).toBe(0);

    // The next connection subscribes from the position loaded.
    client.connect();
    await sub.ready(3000);
    expect(tokens).toBe(1);
    expect(states).toBe(1);
    expect(server.lastSubscribe).toMatchObject({ token: 'token', recover: true, offset: 5, epoch: 'e' });
  });

  test('getData of a subscription not called when the client disconnected during getToken', async () => {
    client = new Centrifuge(server.url, { websocket: WebSocket });
    let datas = 0;
    let finish: any;
    const sub = client.newSubscription('ch', {
      getToken: () => new Promise(resolve => { finish = () => resolve('token'); }),
      getData: async () => { datas++; return { a: 1 }; },
    });
    sub.subscribe();
    client.connect();
    await client.ready();
    await delay(20);

    client.disconnect();
    finish();
    await delay(20);
    expect(datas).toBe(0);

    client.connect();
    await sub.ready(3000);
    expect(datas).toBe(1);
    expect(server.lastSubscribe).toMatchObject({ token: 'token', data: { a: 1 } });
  });
});
