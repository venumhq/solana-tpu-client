import { Connection, PublicKey } from '@solana/web3.js';
import { QUICClient } from '@matrixai/quic';
import bs58 from 'bs58';
import selfsigned from 'selfsigned';

export interface TpuClientOptions {
  fanoutSlots: number;
  maxAddressesPerSend: number;
  socketRefreshMs: number;
  sendTimeoutMs: number;
  retryCount: number;
  logger: Logger;
}

export interface TpuSendResult {
  signature: string;
  slot: number;
  leaders: string[];
  addresses: string[];
  missingLeaders: string[];
  attempted: number;
  succeeded: number;
  failed: number;
}

export interface QuicSendParams {
  address: string;
  payload: Uint8Array;
  timeoutMs: number;
}

export interface QuicTransport {
  send(params: QuicSendParams): Promise<void>;
}

export interface Logger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

export interface ClusterNodeLike {
  pubkey: string;
  tpuQuic?: string | null | undefined;
}

interface CachedClient {
  clientPromise: Promise<InstanceType<typeof QUICClient>>;
  expiresAt: number;
}

interface AddressTelemetry {
  ewmaMs: number | null;
  successCount: number;
  failureCount: number;
}

type LeaderLike = string | PublicKey;

const DEFAULT_OPTIONS: TpuClientOptions = {
  fanoutSlots: 12,
  maxAddressesPerSend: 2,
  socketRefreshMs: 5 * 60_000,
  sendTimeoutMs: 1_500,
  retryCount: 1,
  logger: createNoopLogger(),
};

const pemsPromise = selfsigned.generate(
  [{ name: 'commonName', value: 'solana-tpu-client' }],
  { algorithm: 'ed25519', keySize: 2048 } as never,
) as Promise<{ private: string; cert: string }>;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    delay(timeoutMs).then(() => {
      throw new Error(`${label} timed out after ${timeoutMs}ms`);
    }),
  ]);
}

export function createNoopLogger(): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
  };
}

export function parseSocketAddress(address: string): { host: string; port: number } {
  if (address.startsWith('[')) {
    const close = address.indexOf(']');
    const host = address.slice(1, close);
    const port = Number(address.slice(close + 2));
    if (!host || !Number.isInteger(port) || port <= 0) {
      throw new Error(`Invalid TPU socket: ${address}`);
    }
    return { host, port };
  }

  const idx = address.lastIndexOf(':');
  const host = address.slice(0, idx);
  const port = Number(address.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid TPU socket: ${address}`);
  }
  return { host, port };
}

function decodeShortVecLength(bytes: Uint8Array): { length: number; size: number } {
  let length = 0;
  let size = 0;
  let shift = 0;

  while (size < bytes.length) {
    const value = bytes[size]!;
    length |= (value & 0x7f) << shift;
    size += 1;
    if ((value & 0x80) === 0) return { length, size };
    shift += 7;
  }

  throw new Error('Failed to decode shortvec signature length');
}

export function signatureFromSerializedTransaction(serialized: Uint8Array): string {
  const { length: signatureCount, size } = decodeShortVecLength(serialized);
  if (signatureCount < 1) throw new Error('Serialized transaction has no signatures');
  const sigOffset = size;
  const sigEnd = sigOffset + 64;
  if (sigEnd > serialized.length) throw new Error('Serialized transaction signature is truncated');
  return bs58.encode(serialized.slice(sigOffset, sigEnd));
}

export function resolveLeaderTpuAddresses(
  leaders: readonly LeaderLike[],
  clusterNodes: readonly ClusterNodeLike[],
  maxAddresses: number,
): string[] {
  const sockets = new Map<string, string>();
  for (const node of clusterNodes) {
    if (node.tpuQuic) sockets.set(node.pubkey, node.tpuQuic);
  }

  const uniqueAddresses = new Set<string>();
  for (const leader of leaders) {
    const leaderKey = typeof leader === 'string' ? leader : leader.toBase58();
    const address = sockets.get(leaderKey);
    if (!address) continue;
    uniqueAddresses.add(address);
    if (uniqueAddresses.size >= maxAddresses) break;
  }

  return [...uniqueAddresses];
}

export function rankTpuAddresses(
  addresses: readonly string[],
  telemetry: ReadonlyMap<string, AddressTelemetry>,
): string[] {
  return [...addresses].sort((a, b) => {
    const aStats = telemetry.get(a);
    const bStats = telemetry.get(b);

    const aHasLatency = aStats?.ewmaMs != null;
    const bHasLatency = bStats?.ewmaMs != null;
    if (aHasLatency !== bHasLatency) return aHasLatency ? -1 : 1;
    if (aHasLatency && bHasLatency && aStats!.ewmaMs !== bStats!.ewmaMs) {
      return aStats!.ewmaMs! - bStats!.ewmaMs!;
    }

    const aFailures = aStats?.failureCount ?? 0;
    const bFailures = bStats?.failureCount ?? 0;
    if (aFailures !== bFailures) return aFailures - bFailures;

    return a.localeCompare(b);
  });
}

export class MatrixQuicTransport implements QuicTransport {
  private readonly clients = new Map<string, CachedClient>();
  private readonly idleTtlMs = 15_000;

  async send({ address, payload, timeoutMs }: QuicSendParams): Promise<void> {
    const client = await this.getClient(address, timeoutMs);

    try {
      const stream = client.connection.newStream('uni');
      const writer = stream.writable.getWriter();
      try {
        await withTimeout(writer.write(payload), timeoutMs, `QUIC write ${address}`);
        void withTimeout(writer.close(), timeoutMs, `QUIC close ${address}`).catch(() => {});
      } finally {
        writer.releaseLock();
      }
    } catch (error) {
      await this.invalidateClient(address).catch(() => {});
      throw error;
    }
  }

  private async getClient(address: string, timeoutMs: number): Promise<InstanceType<typeof QUICClient>> {
    const cached = this.clients.get(address);
    if (cached && cached.expiresAt > Date.now()) {
      const client = await cached.clientPromise.catch((error) => {
        this.clients.delete(address);
        throw error;
      });
      if (!client.closed) {
        cached.expiresAt = Date.now() + this.idleTtlMs;
        return client;
      }
      this.clients.delete(address);
    }

    const { host, port } = parseSocketAddress(address);
    const pems = await pemsPromise;
    const clientPromise = withTimeout(
      QUICClient.createQUICClient({
        host,
        port,
        serverName: host,
        crypto: {
          ops: {
            randomBytes: async (data: ArrayBuffer): Promise<void> => {
              globalThis.crypto.getRandomValues(new Uint8Array(data));
            },
          },
        },
        config: {
          key: pems.private,
          cert: pems.cert,
          verifyPeer: false,
          applicationProtos: ['solana-tpu'],
          keepAliveIntervalTime: 5_000,
          maxIdleTimeout: 15_000,
        },
      }),
      timeoutMs,
      `QUIC connect ${address}`,
    );

    this.clients.set(address, {
      clientPromise,
      expiresAt: Date.now() + this.idleTtlMs,
    });
    return clientPromise;
  }

  private async invalidateClient(address: string): Promise<void> {
    const cached = this.clients.get(address);
    this.clients.delete(address);
    if (!cached) return;

    const client = await cached.clientPromise.catch(() => null);
    if (client && !client.closed) {
      await client.destroy({ force: true }).catch(() => {});
    }
  }
}

export class TpuClient {
  private readonly opts: TpuClientOptions;
  private clusterSockets = new Map<string, string>();
  private clusterSocketsExpiresAt = 0;
  private readonly telemetry = new Map<string, AddressTelemetry>();

  constructor(
    private readonly connection: Connection,
    options: Partial<TpuClientOptions> = {},
    private readonly transport: QuicTransport = new MatrixQuicTransport(),
  ) {
    this.opts = { ...DEFAULT_OPTIONS, ...options };
  }

  async getLeaderSockets(slot?: number): Promise<{
    slot: number;
    leaders: string[];
    addresses: string[];
    missingLeaders: string[];
  }> {
    const currentSlot = slot ?? await this.connection.getSlot('processed');
    const [leaders, clusterNodes] = await Promise.all([
      this.connection.getSlotLeaders(currentSlot, this.opts.fanoutSlots),
      this.getClusterNodes(),
    ]);

    const leaderKeys = leaders.map((leader) => typeof leader === 'string' ? leader : leader.toBase58());
    const unresolvedAddresses = resolveLeaderTpuAddresses(leaderKeys, clusterNodes, this.opts.fanoutSlots);
    const addresses = rankTpuAddresses(unresolvedAddresses, this.telemetry).slice(0, this.opts.maxAddressesPerSend);
    const knownSockets = new Set(clusterNodes.filter((node) => node.tpuQuic).map((node) => node.pubkey));
    const missingLeaders = leaderKeys.filter((leader) => !knownSockets.has(leader));

    return { slot: currentSlot, leaders: leaderKeys, addresses, missingLeaders };
  }

  async sendRawTransaction(serialized: Uint8Array, slot?: number): Promise<TpuSendResult> {
    const signature = signatureFromSerializedTransaction(serialized);
    const { slot: targetSlot, leaders, addresses, missingLeaders } = await this.getLeaderSockets(slot);

    if (addresses.length === 0) {
      this.opts.logger.warn('No TPU QUIC addresses available', {
        signature,
        slot: targetSlot,
        leaderCount: leaders.length,
        missingLeaderCount: missingLeaders.length,
      });
      return {
        signature,
        slot: targetSlot,
        leaders,
        addresses,
        missingLeaders,
        attempted: 0,
        succeeded: 0,
        failed: 0,
      };
    }

    const results = await Promise.allSettled(
      addresses.map((address) => this.sendWithRetry(address, serialized)),
    );

    let succeeded = 0;
    let firstError: string | null = null;
    for (const result of results) {
      if (result.status === 'fulfilled') {
        succeeded += 1;
      } else if (firstError == null) {
        firstError = String(result.reason);
      }
    }

    const failed = results.length - succeeded;
    this.opts.logger.info('TPU QUIC send complete', {
      signature,
      slot: targetSlot,
      targeted: addresses.length,
      succeeded,
      failed,
      firstError: firstError ?? undefined,
    });

    return {
      signature,
      slot: targetSlot,
      leaders,
      addresses,
      missingLeaders,
      attempted: results.length,
      succeeded,
      failed,
    };
  }

  private async getClusterNodes(): Promise<ClusterNodeLike[]> {
    if (Date.now() < this.clusterSocketsExpiresAt && this.clusterSockets.size > 0) {
      return [...this.clusterSockets.entries()].map(([pubkey, tpuQuic]) => ({ pubkey, tpuQuic }));
    }

    const clusterNodes = await this.connection.getClusterNodes() as unknown as ClusterNodeLike[];
    this.clusterSockets = new Map(
      clusterNodes
        .filter((node) => node.tpuQuic)
        .map((node) => [node.pubkey, node.tpuQuic as string]),
    );
    this.clusterSocketsExpiresAt = Date.now() + this.opts.socketRefreshMs;

    return clusterNodes.map((node) => ({ pubkey: node.pubkey, tpuQuic: node.tpuQuic }));
  }

  private async sendWithRetry(address: string, payload: Uint8Array): Promise<void> {
    let attempt = 0;
    while (true) {
      const startedAt = performance.now();
      try {
        await this.transport.send({
          address,
          payload,
          timeoutMs: this.opts.sendTimeoutMs,
        });
        this.recordSuccess(address, performance.now() - startedAt);
        return;
      } catch (error) {
        this.recordFailure(address);
        attempt += 1;
        if (attempt > this.opts.retryCount) throw error;
      }
    }
  }

  private recordSuccess(address: string, latencyMs: number): void {
    const current = this.telemetry.get(address) ?? { ewmaMs: null, successCount: 0, failureCount: 0 };
    const ewmaMs = current.ewmaMs == null
      ? latencyMs
      : (current.ewmaMs * 0.7) + (latencyMs * 0.3);
    this.telemetry.set(address, {
      ewmaMs,
      successCount: current.successCount + 1,
      failureCount: current.failureCount,
    });
  }

  private recordFailure(address: string): void {
    const current = this.telemetry.get(address) ?? { ewmaMs: null, successCount: 0, failureCount: 0 };
    this.telemetry.set(address, {
      ewmaMs: current.ewmaMs,
      successCount: current.successCount,
      failureCount: current.failureCount + 1,
    });
  }
}
