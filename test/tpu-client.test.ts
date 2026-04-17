import { describe, expect, it, vi } from 'vitest';
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  TpuClient,
  parseSocketAddress,
  rankTpuAddresses,
  resolveLeaderTpuAddresses,
  signatureFromSerializedTransaction,
} from '../src/tpu-client.js';

describe('tpu-client helpers', () => {
  it('parses ipv4 sockets', () => {
    expect(parseSocketAddress('1.2.3.4:8001')).toEqual({ host: '1.2.3.4', port: 8001 });
  });

  it('parses bracketed ipv6 sockets', () => {
    expect(parseSocketAddress('[2001:db8::1]:8001')).toEqual({ host: '2001:db8::1', port: 8001 });
  });

  it('dedupes and limits leader TPU addresses', () => {
    const leaders = ['leader-a', 'leader-b', 'leader-c', 'leader-a'];
    const clusterNodes = [
      { pubkey: 'leader-a', tpuQuic: '1.1.1.1:8001' },
      { pubkey: 'leader-b', tpuQuic: '1.1.1.1:8001' },
      { pubkey: 'leader-c', tpuQuic: '2.2.2.2:8001' },
    ];

    expect(resolveLeaderTpuAddresses(leaders, clusterNodes, 2)).toEqual([
      '1.1.1.1:8001',
      '2.2.2.2:8001',
    ]);
  });

  it('ranks measured latency before failures and lexical fallback', () => {
    const telemetry = new Map([
      ['3.3.3.3:8001', { ewmaMs: 12, successCount: 2, failureCount: 0 }],
      ['2.2.2.2:8001', { ewmaMs: 25, successCount: 1, failureCount: 0 }],
      ['4.4.4.4:8001', { ewmaMs: null, successCount: 0, failureCount: 1 }],
    ]);

    expect(rankTpuAddresses([
      '1.1.1.1:8001',
      '2.2.2.2:8001',
      '3.3.3.3:8001',
      '4.4.4.4:8001',
    ], telemetry)).toEqual([
      '3.3.3.3:8001',
      '2.2.2.2:8001',
      '1.1.1.1:8001',
      '4.4.4.4:8001',
    ]);
  });

  it('extracts the signature from serialized tx bytes', () => {
    const payer = Keypair.generate();
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: '11111111111111111111111111111111',
      instructions: [
        SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 }),
      ],
    }).compileToV0Message());
    tx.sign([payer]);

    expect(signatureFromSerializedTransaction(tx.serialize())).toBe(bs58.encode(tx.signatures[0]!));
  });
});

describe('TpuClient', () => {
  it('sends to resolved leader sockets', async () => {
    const connection = {
      getSlot: vi.fn().mockResolvedValue(123),
      getSlotLeaders: vi.fn().mockResolvedValue(['leader-a', 'leader-b', 'leader-c']),
      getClusterNodes: vi.fn().mockResolvedValue([
        { pubkey: 'leader-a', tpuQuic: '1.1.1.1:8001' },
        { pubkey: 'leader-b', tpuQuic: '2.2.2.2:8001' },
        { pubkey: 'leader-c', tpuQuic: null },
      ]),
    } as any;

    const send = vi.fn().mockResolvedValue(undefined);
    const client = new TpuClient(connection, { fanoutSlots: 3, maxAddressesPerSend: 3 }, { send });

    const payer = Keypair.generate();
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: '11111111111111111111111111111111',
      instructions: [
        SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 }),
      ],
    }).compileToV0Message());
    tx.sign([payer]);

    const result = await client.sendRawTransaction(tx.serialize());

    expect(send).toHaveBeenCalledTimes(2);
    expect(result.slot).toBe(123);
    expect(result.addresses).toEqual(['1.1.1.1:8001', '2.2.2.2:8001']);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
  });

  it('retries failed sends up to retryCount', async () => {
    const connection = {
      getSlot: vi.fn().mockResolvedValue(1),
      getSlotLeaders: vi.fn().mockResolvedValue(['leader-a']),
      getClusterNodes: vi.fn().mockResolvedValue([
        { pubkey: 'leader-a', tpuQuic: '1.1.1.1:8001' },
      ]),
    } as any;

    const send = vi.fn()
      .mockRejectedValueOnce(new Error('first fail'))
      .mockResolvedValueOnce(undefined);
    const client = new TpuClient(connection, { retryCount: 1 }, { send });

    const payer = Keypair.generate();
    const tx = new VersionedTransaction(new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: '11111111111111111111111111111111',
      instructions: [
        SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 }),
      ],
    }).compileToV0Message());
    tx.sign([payer]);

    const result = await client.sendRawTransaction(tx.serialize());

    expect(send).toHaveBeenCalledTimes(2);
    expect(result.succeeded).toBe(1);
  });
});
