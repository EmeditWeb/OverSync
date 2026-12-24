import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { QUOTE_TTL_MS } from '../lib/quoteFreshness';
import BridgeForm from './BridgeForm';
import type { NetworkModeState } from '../lib/useNetworkMode';

vi.mock('@stellar/stellar-sdk', () => ({
  Horizon: { Server: vi.fn() },
  Asset: { native: vi.fn() },
  Operation: { payment: vi.fn() },
  TransactionBuilder: vi.fn(),
  Memo: { text: vi.fn() },
}));

vi.mock('../config/networks', () => ({
  isTestnet: vi.fn(() => true),
  isMainnetEnabled: vi.fn(() => false),
  STELLAR_MAINNET_PASSPHRASE: 'Public Global Stellar Network ; September 2015',
  STELLAR_TESTNET_PASSPHRASE: 'Test SDF Network ; September 2015',
  getCurrentNetwork: vi.fn(() => ({
    ethereum: {
      id: 11155111,
      name: 'sepolia',
      displayName: 'Sepolia Testnet',
      rpcUrl: 'https://sepolia.example.com',
      explorerUrl: 'https://sepolia.etherscan.io',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      testnet: true,
    },
    stellar: {
      name: 'testnet',
      displayName: 'Stellar Testnet',
      horizonUrl: 'https://horizon-testnet.stellar.org',
      networkPassphrase: 'Test SDF Network ; September 2015',
      explorerUrl: 'https://stellar.expert/explorer/testnet',
      testnet: true,
    },
  })),
}));

vi.mock('../lib/parseHtlcReceipt', () => ({
  parseHtlcReceipt: vi.fn(() => null),
}));

const useBackendStatusMock = vi.fn();
vi.mock('../lib/useBackendStatus', () => ({
  useBackendStatus: (...args: unknown[]) => useBackendStatusMock(...args),
}));

const testnetState: NetworkModeState = {
  mode: 'testnet',
  requestedMode: 'testnet',
  expectedEthChainIdHex: '0xaa36a7',
  expectedStellarPassphrase: 'Test SDF Network ; September 2015',
  metamaskChainId: '0xaa36a7',
  metamaskConnected: true,
  metamaskMatches: true,
  freighterNetworkPassphrase: 'Test SDF Network ; September 2015',
  freighterConnected: true,
  freighterMatches: true,
  hasAnyMismatch: false,
  setMode: vi.fn(),
  syncWalletsToAppMode: vi.fn(),
  refreshWalletNetworks: vi.fn(),
  guard: {
    mode: 'testnet',
    isMainnetEnabled: false,
    status: 'testnet',
    reason: '',
    disableUiActions: false,
  },
};

function priceResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      xlmPerEth: 10_000,
      ethUsd: 2_500,
      xlmUsd: 0.25,
      source: 'cache',
      fetchedAt: Date.now(),
      ...overrides,
    }),
  } as unknown as Response;
}

describe('BridgeForm quote freshness', () => {
  let ethereumRequest: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useBackendStatusMock.mockReturnValue({
      status: 'reachable',
      isReady: true,
      isLoading: false,
      lastChecked: new Date(),
      errorMessage: null,
      retry: vi.fn(),
      refresh: vi.fn(),
    });
    ethereumRequest = vi.fn(async () => '0x0');
    Object.defineProperty(window, 'ethereum', {
      writable: true,
      value: { request: ethereumRequest, selectedAddress: '0x1234' },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  const renderForm = (initialOrderId?: string) =>
    render(
      <BridgeForm
        ethAddress="0x1234567890123456789012345678901234567890"
        stellarAddress="GABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"
        signStellarTransaction={vi.fn().mockResolvedValue('')}
        networkState={testnetState}
        initialOrderId={initialOrderId}
      />,
    );

  test('refresh quote is accessible and does not call wallet APIs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) return priceResponse();
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    await userEvent.type(screen.getByPlaceholderText('0.0'), '1');

    await waitFor(() => expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/api/prices'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('quote-route')).toHaveTextContent('ETH → XLM'));

    const walletCallsBefore = ethereumRequest.mock.calls.length;
    const refreshButton = screen.getByRole('button', { name: /Refresh quote/i });
    expect(refreshButton).toBeEnabled();
    await userEvent.click(refreshButton);

    await waitFor(() =>
      expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('/api/prices'))).toHaveLength(2),
    );
    expect(ethereumRequest.mock.calls.length).toBe(walletCallsBefore);
  });

  test('marks expired quotes clearly and keeps the amount usable for retry', async () => {
    let browserNow = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => browserNow);
    let priceCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) {
        priceCalls += 1;
        return priceResponse({ fetchedAt: browserNow });
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    const input = screen.getByPlaceholderText('0.0');
    await userEvent.type(input, '1');

    await waitFor(() => expect(screen.getByRole('button', { name: /Refresh quote/i })).toBeEnabled());
    expect(screen.queryByText(/Quote expired\. The estimate/i)).not.toBeInTheDocument();

    browserNow += QUOTE_TTL_MS + 1;

    await waitFor(
      () => expect(screen.getByText(/Quote expired\. The estimate/i)).toBeInTheDocument(),
      { timeout: 3_000 },
    );
    // The form state stays usable.
    expect(input).toHaveValue('1');
    expect(screen.getByRole('button', { name: /Quote Expired/i })).toBeDisabled();

    const retryButton = screen.getByRole('button', { name: /Retry quote/i });
    expect(retryButton).toBeInTheDocument();
    await userEvent.click(retryButton);

    await waitFor(() => expect(priceCalls).toBe(2));
    await waitFor(() => expect(screen.queryByText(/Quote expired\. The estimate/i)).not.toBeInTheDocument());
    expect(input).toHaveValue('1');
    expect(screen.getByRole('button', { name: 'Bridge' })).toBeEnabled();
  });

  test('keeps a new quote fresh when the browser clock is two minutes ahead', async () => {
    const browserNow = 1_700_000_000_000 + 2 * 60_000;
    vi.spyOn(Date, 'now').mockImplementation(() => browserNow);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) {
        // The relayer clock is two minutes behind the browser clock.
        return priceResponse({ fetchedAt: browserNow - 2 * 60_000 });
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    await userEvent.type(screen.getByPlaceholderText('0.0'), '1');

    await waitFor(() => expect(screen.getByRole('button', { name: /Refresh quote/i })).toBeEnabled());
    expect(screen.queryByText(/Quote expired\. The estimate/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bridge' })).toBeEnabled();
  });

  test('keeps Refund and New Bridge enabled for a restored order with a past timelock', async () => {
    const pastTimelock = Math.floor(Date.now() / 1_000) - 3_600;
    const restoredOrder = {
      id: 'order-restored',
      direction: 'eth_to_xlm',
      status: 'src_locked',
      hashlock: `0x${'1'.repeat(64)}`,
      src: {
        chain: 'ethereum',
        address: '0x1234567890123456789012345678901234567890',
        asset: 'ETH',
        amount: '1000000000000000000',
        orderId: '1',
        lockTx: `0x${'3'.repeat(64)}`,
        lockBlock: 1,
        timelock: pastTimelock,
      },
      dst: {
        chain: 'stellar',
        address: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890',
        asset: 'XLM',
        amount: '100000000',
        timelock: null,
      },
      createdAt: (pastTimelock - 60) * 1_000,
      updatedAt: Date.now() - 1_000,
      networkMode: 'testnet',
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/orders/order-restored')) {
        return { ok: true, status: 200, json: async () => restoredOrder } as unknown as Response;
      }
      if (url.includes('/api/prices')) return priceResponse();
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm('order-restored');

    const refundButton = await screen.findByRole('button', { name: 'Refund order' });
    expect(refundButton).toBeEnabled();
    expect(screen.getByRole('button', { name: 'New Bridge' })).toBeEnabled();
    expect(screen.queryByText(/Order is stale or expired/i)).not.toBeInTheDocument();
  });

  test('shows an accessible retry control when the price feed fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/api/prices')) {
        return new Response(JSON.stringify({ error: 'down' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
    });

    renderForm();
    await userEvent.type(screen.getByPlaceholderText('0.0'), '1');

    await waitFor(() => expect(screen.getByText(/Live price feed unreachable/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /Retry quote/i })).toBeEnabled();
  });
});
