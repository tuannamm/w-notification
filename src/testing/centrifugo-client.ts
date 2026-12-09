import type { NotificationRealtimeEvent } from '../domain/models/notification';

export interface CentrifugoPublication {
  readonly channel: string;
  readonly data: NotificationRealtimeEvent;
  readonly offset?: number;
}

export interface CentrifugoReply {
  readonly id?: number;
  readonly connect?: Record<string, unknown>;
  readonly subscribe?: {
    readonly recovered?: boolean;
    readonly epoch?: string;
    readonly offset?: number;
    readonly publications?: ReadonlyArray<{
      readonly data: NotificationRealtimeEvent;
      readonly offset?: number;
    }>;
  };
  readonly error?: {
    readonly code: number;
    readonly message: string;
  };
  readonly push?: {
    readonly channel?: string;
    readonly pub?: {
      readonly data: NotificationRealtimeEvent;
      readonly offset?: number;
    };
  };
}

interface PublicationWaiter {
  readonly predicate: (pub: CentrifugoPublication) => boolean;
  readonly resolve: (pub: CentrifugoPublication) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class CentrifugoTestClient {
  private readonly ws: WebSocket;
  private readonly openPromise: Promise<void>;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (reply: CentrifugoReply) => void; reject: (err: Error) => void }
  >();
  private readonly publications: CentrifugoPublication[] = [];
  private readonly pubWaiters: PublicationWaiter[] = [];
  private readonly closeWaiters: Array<() => void> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.openPromise = new Promise<void>((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener(
        'error',
        () => reject(new Error('WebSocket connection error')),
        { once: true },
      );
    });

    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const [id, waiter] of this.pending.entries()) {
        this.pending.delete(id);
        waiter.reject(new Error('Centrifugo WebSocket closed'));
      }
      while (this.pubWaiters.length > 0) {
        const waiter = this.pubWaiters.shift()!;
        clearTimeout(waiter.timer);
        waiter.reject(new Error('Centrifugo WebSocket closed while waiting'));
      }
      while (this.closeWaiters.length > 0) {
        this.closeWaiters.shift()!();
      }
    });

    this.ws.addEventListener('message', (event) => {
      const text = String(event.data);
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const frame = JSON.parse(trimmed) as CentrifugoReply;
        if (Object.keys(frame).length === 0) {
          if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.send('{}');
          }
          continue;
        }
        if (typeof frame.id === 'number') {
          const waiter = this.pending.get(frame.id);
          if (waiter) {
            this.pending.delete(frame.id);
            waiter.resolve(frame);
          }
          continue;
        }
        if (frame.push?.pub && frame.push.channel) {
          const item: CentrifugoPublication = {
            channel: frame.push.channel,
            data: frame.push.pub.data,
            offset: frame.push.pub.offset,
          };
          const waiterIndex = this.pubWaiters.findIndex((waiter) =>
            waiter.predicate(item),
          );
          if (waiterIndex >= 0) {
            const [waiter] = this.pubWaiters.splice(waiterIndex, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(item);
          } else {
            this.publications.push(item);
          }
        }
      }
    });
  }

  get isClosed(): boolean {
    return (
      this.closed ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    );
  }

  private async sendCommand(
    payload: Record<string, unknown>,
  ): Promise<CentrifugoReply> {
    await this.openPromise;
    if (this.isClosed) {
      throw new Error('Centrifugo WebSocket is closed');
    }
    const id = this.nextId++;
    return new Promise<CentrifugoReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Centrifugo command ${id} timed out`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, ...payload }));
    });
  }

  async connect(token: string): Promise<CentrifugoReply> {
    const reply = await this.sendCommand({ connect: { token } });
    if (reply.error) {
      throw new Error(
        `Connect failed (${reply.error.code}): ${reply.error.message}`,
      );
    }
    return reply;
  }

  async subscribe(
    channel: string,
    opts: { recover?: boolean; offset?: number; epoch?: string } = {},
  ): Promise<CentrifugoReply> {
    return this.sendCommand({ subscribe: { channel, ...opts } });
  }

  async waitForPublication(
    predicate: (pub: CentrifugoPublication) => boolean,
    timeoutMs = 15_000,
    description = 'Centrifugo publication',
  ): Promise<CentrifugoPublication> {
    const bufferedIndex = this.publications.findIndex(predicate);
    if (bufferedIndex >= 0) {
      const [item] = this.publications.splice(bufferedIndex, 1);
      return item;
    }
    if (this.isClosed) {
      throw new Error(
        `Centrifugo WebSocket closed before receiving ${description}`,
      );
    }

    return new Promise<CentrifugoPublication>((resolve, reject) => {
      const waiter: PublicationWaiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.pubWaiters.indexOf(waiter);
          if (idx >= 0) this.pubWaiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for ${description}`));
        }, timeoutMs),
      };
      this.pubWaiters.push(waiter);
    });
  }

  async assertNoPublication(
    predicate: (pub: CentrifugoPublication) => boolean,
    waitMs = 500,
    description = 'unexpected Centrifugo publication',
  ): Promise<void> {
    const existing = this.publications.find(predicate);
    if (existing) {
      throw new Error(
        `Received ${description}: ${JSON.stringify(existing)}`,
      );
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: PublicationWaiter = {
        predicate,
        resolve: (pub) => {
          reject(
            new Error(`Received ${description}: ${JSON.stringify(pub)}`),
          );
        },
        reject: () => {
          // Closing socket while checking absence means nothing arrived.
          resolve();
        },
        timer: setTimeout(() => {
          const idx = this.pubWaiters.indexOf(waiter);
          if (idx >= 0) this.pubWaiters.splice(idx, 1);
          resolve();
        }, waitMs),
      };
      this.pubWaiters.push(waiter);
    });
  }

  clearBufferedPublications(): void {
    this.publications.length = 0;
  }

  async waitForClose(timeoutMs = 10_000): Promise<void> {
    if (this.closed || this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.closeWaiters.indexOf(onClose);
        if (idx >= 0) this.closeWaiters.splice(idx, 1);
        reject(new Error('Timed out waiting for Centrifugo WebSocket close'));
      }, timeoutMs);
      const onClose = () => {
        clearTimeout(timer);
        resolve();
      };
      this.closeWaiters.push(onClose);
    });
  }

  async close(): Promise<void> {
    if (
      this.closed ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      this.ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      this.ws.close();
    });
  }
}
