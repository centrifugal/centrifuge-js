import { Centrifuge } from './centrifuge';
import { State, TransportName } from './types';
import { disconnectedCodes, errorCodes } from './codes';

import { ReadableStream } from 'node:stream/web';

// The server refuses a request with commands over the emulation endpoint. One over its
// limit stops the client, as a WebSocket message over the limit does: it would be too
// large again after a reconnect.

const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// A server behind the http_stream and sse transports which answers the first requests
// with commands with the statuses given, and handles the others.
class EmulationServer {
  connects = 0;
  requests = 0;
  statuses: number[] = [];
  private write: (data: string) => void = () => { /* no-op */ };

  fetch = (url: string, opts: any): Promise<any> => {
    if (url.endsWith('/emulation')) {
      const status = this.statuses[this.requests++] || 204;
      if (status === 204) {
        for (const line of JSON.parse(opts.body).data.trim().split('\n')) {
          const cmd = JSON.parse(line);
          this.reply({ id: cmd.id, ...(cmd.subscribe ? { subscribe: {} } : { rpc: { data: {} } }) });
        }
      }
      return Promise.resolve({ ok: status === 204, status });
    }
    const body = new ReadableStream({
      start: (controller) => {
        this.connect(JSON.parse(opts.body), data => controller.enqueue(new TextEncoder().encode(data + '\n')));
        opts.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
      },
    });
    return Promise.resolve({ ok: true, status: 200, body });
  };

  connect(cmd: any, write: (data: string) => void) {
    this.connects++;
    this.write = write;
    this.reply({ id: cmd.id, connect: { client: 'fake', version: '0.0.0' } });
  }

  private reply(reply: any) {
    this.write(JSON.stringify(reply));
  }
}

describe.each(['http_stream', 'sse'])('refused %s request', (transport) => {
  let server: EmulationServer;
  let client: Centrifuge;

  beforeEach(() => {
    server = new EmulationServer();
    const connect = server.connect.bind(server);
    class FakeEventSource {
      onopen: any;
      onmessage: any;
      closed = false;
      constructor(url: string) {
        setTimeout(() => {
          this.onopen();
          connect(JSON.parse(new URL(url).searchParams.get('cf_connect')!), data => setTimeout(() => {
            if (!this.closed) {
              this.onmessage({ data });
            }
          }, 0));
        }, 0);
      }
      close() { this.closed = true; }
    }
    client = new Centrifuge([{
      transport: transport as TransportName,
      endpoint: 'http://localhost:1/connection/' + transport,
    }], {
      fetch: server.fetch,
      readableStream: ReadableStream,
      eventsource: FakeEventSource,
      emulationEndpoint: 'http://localhost:1/emulation',
      timeout: 500,
      minReconnectDelay: 1,
      maxReconnectDelay: 10,
    });
  });

  afterEach(() => client.disconnect());

  function subscribe(count: number) {
    return Array.from({ length: count }, (_, i) => {
      const sub = client.newSubscription('ch' + i);
      sub.subscribe();
      return sub;
    });
  }

  test('stops the client when subscribes are too large together', async () => {
    server.statuses = [413];
    subscribe(3);
    const disconnected = new Promise<any>(resolve => client.once('disconnected', resolve));
    client.connect();
    expect(await disconnected).toEqual({ code: disconnectedCodes.messageSizeLimit, reason: 'message size limit exceeded' });
    await delay(50);
    expect(client.state).toBe(State.Disconnected);
    expect(server.connects).toBe(1);
    expect(server.requests).toBe(1);
  });

  test('ends the calls when one is too large', async () => {
    client.connect();
    await client.ready();
    server.statuses = [413];
    await expect(client.rpc('m', {})).rejects.toMatchObject({ code: errorCodes.connectionClosed });
    expect(client.state).toBe(State.Disconnected);
  });

  test('of a connection that was replaced does not stop the client', async () => {
    client.connect();
    await client.ready();
    let respond: any;
    (client as any)._transport.options.fetch = () => new Promise(resolve => { respond = resolve; });
    const call = expect(client.rpc('m', {})).rejects.toMatchObject({ code: errorCodes.connectionClosed });
    await delay(10);
    client.disconnect();
    client.connect();
    respond({ ok: false, status: 413 });
    await call;
    await client.ready();
    await delay(20);
    expect(client.state).toBe(State.Connected);
  });

  // Sending the subscribes one by one would add requests when the server or a proxy
  // asks for fewer.
  test.each([400, 429])('with status %d sends the subscribes together again after a reconnect', async (status) => {
    server.statuses = [status];
    const subs = subscribe(5);
    client.connect();
    await Promise.all(subs.map(sub => sub.ready(3000)));
    expect(server.connects).toBe(2);
    expect(server.requests).toBe(2);
  });
});
